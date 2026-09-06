import type { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { db, pool } from "../db";
import { idempotencyKeys } from "@shared/schema";
import { eq, lt, and } from "drizzle-orm";

const IDEMPOTENCY_TTL_HOURS = 24;
const MAX_KEY_LENGTH = 255;
const IN_FLIGHT_STATUS = 0; // sentinel response_status for in-flight claims

export function hashRequestBody(body: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(body ?? null)).digest("hex");
}

export interface IdempotentResponse {
  status: number;
  body: Record<string, unknown>;
}

export type ClaimResult =
  | { kind: "claimed" }                                    // first request — proceed
  | { kind: "replay"; cached: IdempotentResponse }         // identical completed request — return cached
  | { kind: "in_flight" }                                  // identical request still processing on another worker
  | { kind: "conflict" };                                  // same key but different endpoint/hash

/**
 * Atomic claim: inserts a sentinel "in-flight" row, OR returns the existing row's state.
 * Expired rows are overwritten in-place so keys are reusable after TTL without waiting on the purge job.
 */
export async function claimIdempotencyKey(
  key: string, endpoint: string, requestHash: string,
): Promise<ClaimResult> {
  const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_HOURS * 60 * 60 * 1000);
  // INSERT with ON CONFLICT: claim if expired; otherwise leave existing row alone and return it.
  const result = await pool.query<{
    key: string; endpoint: string; request_hash: string;
    response_status: number; response_body: Record<string, unknown>;
    expires_at: Date; was_claimed: boolean;
  }>(
    `INSERT INTO idempotency_keys (key, endpoint, request_hash, response_status, response_body, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (key) DO UPDATE
       SET endpoint = EXCLUDED.endpoint,
           request_hash = EXCLUDED.request_hash,
           response_status = EXCLUDED.response_status,
           response_body = EXCLUDED.response_body,
           expires_at = EXCLUDED.expires_at,
           created_at = NOW()
       WHERE idempotency_keys.expires_at < NOW()
     RETURNING key, endpoint, request_hash, response_status, response_body, expires_at,
               (xmax = 0 OR created_at = NOW()) AS was_claimed`,
    [key, endpoint, requestHash, IN_FLIGHT_STATUS, JSON.stringify({ inFlight: true }), expiresAt],
  );

  if (result.rows.length === 0) {
    // Conflict happened, no row was overwritten (existing row not expired) — read it.
    const existing = await pool.query<{
      endpoint: string; request_hash: string; response_status: number; response_body: Record<string, unknown>;
    }>(`SELECT endpoint, request_hash, response_status, response_body FROM idempotency_keys WHERE key = $1`, [key]);
    if (existing.rows.length === 0) {
      // Race: row vanished (e.g. purge). Treat as new claim attempt.
      return claimIdempotencyKey(key, endpoint, requestHash);
    }
    const row = existing.rows[0];
    if (row.endpoint !== endpoint || row.request_hash !== requestHash) return { kind: "conflict" };
    if (row.response_status === IN_FLIGHT_STATUS) return { kind: "in_flight" };
    return { kind: "replay", cached: { status: row.response_status, body: row.response_body } };
  }

  const row = result.rows[0];
  if (row.was_claimed) return { kind: "claimed" };
  if (row.endpoint !== endpoint || row.request_hash !== requestHash) return { kind: "conflict" };
  if (row.response_status === IN_FLIGHT_STATUS) return { kind: "in_flight" };
  return { kind: "replay", cached: { status: row.response_status, body: row.response_body } };
}

export async function finalizeIdempotencyResponse(
  key: string, status: number, body: Record<string, unknown>,
): Promise<void> {
  try {
    await pool.query(
      `UPDATE idempotency_keys SET response_status = $1, response_body = $2::jsonb WHERE key = $3`,
      [status, JSON.stringify(body), key],
    );
  } catch (err) {
    console.warn(`[idempotency] finalize failed key=${key}: ${err instanceof Error ? err.message : err}`);
  }
}

export async function releaseIdempotencyClaim(key: string): Promise<void> {
  // Called when the request errors out (5xx) so that retries can re-attempt.
  try {
    await pool.query(`DELETE FROM idempotency_keys WHERE key = $1 AND response_status = $2`, [key, IN_FLIGHT_STATUS]);
  } catch (err) {
    console.warn(`[idempotency] release failed key=${key}: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Express middleware factory: atomically claims the Idempotency-Key.
 * - First request: claims & proceeds; finalizes response on completion.
 * - Replay: returns cached response with `Idempotency-Replay: true`.
 * - In-flight (concurrent duplicate): 409 with retry hint.
 * - Conflict (same key, different endpoint/body): 409.
 * - Missing header: passes through unchanged (backward compat).
 */
export function idempotencyMiddleware(endpoint: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const rawKey = (req.headers["idempotency-key"] || req.headers["x-idempotency-key"]) as string | undefined;
    if (!rawKey) { next(); return; }
    const key = String(rawKey).slice(0, MAX_KEY_LENGTH);
    const requestHash = hashRequestBody(req.body);

    let claim: ClaimResult;
    try {
      claim = await claimIdempotencyKey(key, endpoint, requestHash);
    } catch (err) {
      // Fail CLOSED: if the idempotency store is unavailable, refuse the write rather than risk
      // duplicate side effects. Set IDEMPOTENCY_FAIL_OPEN=true to override.
      const failOpen = process.env.IDEMPOTENCY_FAIL_OPEN === "true";
      console.warn(`[idempotency] claim failed (failOpen=${failOpen}): ${err instanceof Error ? err.message : err}`);
      if (failOpen) { next(); return; }
      res.status(503).json({
        error: "idempotency_unavailable",
        message: "Idempotency store is temporarily unavailable — retry shortly",
        retryAfter: 5,
      });
      return;
    }

    if (claim.kind === "replay") {
      res.setHeader("Idempotency-Replay", "true");
      // Also surface the flag in the body so HTTP clients that don't introspect headers
      // (curl scripts, simple SDKs) can branch on it deterministically.
      const replayBody = (claim.cached.body && typeof claim.cached.body === "object" && !Array.isArray(claim.cached.body))
        ? { ...claim.cached.body, deduplicated: true }
        : claim.cached.body;
      res.status(claim.cached.status).json(replayBody);
      return;
    }
    if (claim.kind === "conflict") {
      res.status(409).json({
        error: "Idempotency-Key conflict",
        message: "Same key reused with a different request body or endpoint",
      });
      return;
    }
    if (claim.kind === "in_flight") {
      res.status(409).json({
        error: "Idempotency-Key in_flight",
        message: "An identical request is still being processed — retry shortly",
        retryAfter: 2,
      });
      return;
    }

    // Wrap response.json to finalize the claim on completion (or release on 5xx).
    let finalized = false;
    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      const status = res.statusCode || 200;
      if (!finalized) {
        finalized = true;
        if (status >= 500) {
          void releaseIdempotencyClaim(key);
        } else if (body && typeof body === "object") {
          void finalizeIdempotencyResponse(key, status, body as Record<string, unknown>);
        }
      }
      return originalJson(body);
    }) as Response["json"];

    res.on("close", () => {
      if (!finalized) {
        finalized = true;
        // Connection dropped before response — release claim so client can retry.
        void releaseIdempotencyClaim(key);
      }
    });

    next();
  };
}

export async function purgeExpiredIdempotencyKeys(): Promise<number> {
  const result = await db.delete(idempotencyKeys).where(lt(idempotencyKeys.expiresAt, new Date())).returning({ key: idempotencyKeys.key });
  return result.length;
}
