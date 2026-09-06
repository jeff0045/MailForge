import { db } from "../db";
import { brainCallbackOutbox } from "@shared/schema";
import { eq, and, lte, lt, sql } from "drizzle-orm";
import { resolveBrainCallbackUrl } from "../utils/brain-callback";
import { recordHeartbeat, registerExpectedWorker } from "../utils/heartbeat";
import { recordCallbackOutcome, emitCallbackFailedEvent } from "../utils/callback-stats";

const POLL_INTERVAL_MS = 2000;
const BATCH_SIZE = 25;
export const MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 5000;
const RETENTION_HOURS = 72;

/**
 * HTTP statuses that indicate a real client-side bug Brain will not self-heal
 * from. Everything else — including 401 (auth/config drift), 408, 429, all
 * 5xx, and network errors — is treated as transient and retried with backoff.
 *
 * Rationale (2026-05-27 incident): 1,970 callbacks were silently wedged for
 * ~3h after a Brain deploy gap left MAILFORGE_WEBHOOK_SECRET unset. Marking
 * 401 as `permanent` meant zero auto-recovery once Brain re-deployed; manual
 * SQL was required to reset the backlog. 401 is virtually always a deploy
 * gap, key rotation, or secret resync — all of which recover within minutes.
 *
 * Locked in by script/test-callback-retry-classification.ts.
 */
export const PERMANENT_HTTP_STATUSES: ReadonlySet<number> = new Set([
  400, 403, 404, 410, 422,
]);

export function isPermanentCallbackStatus(status: number): boolean {
  return PERMANENT_HTTP_STATUSES.has(status);
}

let intervalHandle: NodeJS.Timeout | null = null;
let cleanupHandle: NodeJS.Timeout | null = null;
let isProcessing = false;

/**
 * Backoff curve per attempt (1-indexed — `attempt` is the count AFTER the
 * just-failed try has been recorded):
 *   attempt=1 → 60s   attempt=2 → 5m   attempt=3 → 30m   attempt=4 → 2h
 * After MAX_ATTEMPTS (5) the row is marked terminal `failed`.
 *
 * Total time to dead: ~2h40m. Auth/config gaps that take longer than that
 * are operator-paged anyway (callback storm threshold + heartbeat alerts).
 */
export function backoffMs(attempt: number): number {
  const SCHEDULE = [60_000, 300_000, 1_800_000, 7_200_000];
  const idx = Math.max(0, Math.min(attempt - 1, SCHEDULE.length - 1));
  return SCHEDULE[idx];
}

export async function enqueueBrainCallback(
  callbackUrl: string,
  eventType: string,
  payload: Record<string, unknown>,
  correlationId?: string | null,
): Promise<number | null> {
  try {
    const [row] = await db.insert(brainCallbackOutbox).values({
      callbackUrl,
      eventType,
      correlationId: correlationId ?? null,
      payload,
      nextAttemptAt: new Date(),
    }).returning({ id: brainCallbackOutbox.id });
    return row?.id ?? null;
  } catch (err) {
    console.error(`[callback-outbox] enqueue_failed`, {
      callbackUrl, eventType, correlationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function processBatch(): Promise<void> {
  if (isProcessing) return;
  isProcessing = true;
  // T-9.7 round 2: heartbeat moved from entry to end-of-success (see below).
  // Architect flagged that on-entry beats hide fast error loops.
  let tickSucceeded = false;
  try {
    // Two-phase claim: lock + transition to 'processing' so other instances cannot re-claim
    // even after the row lock is released. A stuck 'processing' row is reclaimed by the
    // stale-lease sweeper below (see reclaimStaleProcessing).
    const claimed = await db.execute<{ id: number; callback_url: string; event_type: string; correlation_id: string | null; payload: Record<string, unknown>; attempts: number }>(sql`
      WITH due AS (
        SELECT id FROM brain_callback_outbox
        WHERE status = 'pending' AND next_attempt_at <= NOW()
        ORDER BY next_attempt_at
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE brain_callback_outbox o
      SET status = 'processing', attempts = o.attempts + 1, next_attempt_at = NOW() + INTERVAL '2 minutes'
      FROM due
      WHERE o.id = due.id
      RETURNING o.id, o.callback_url, o.event_type, o.correlation_id, o.payload, o.attempts
    `);

    const rows = (claimed as any).rows ?? [];
    if (rows.length === 0) {
      // T-9.7 round 3: empty batch IS a successful tick — refresh heartbeat
      // before early return, otherwise an idle-but-healthy worker eventually
      // looks stale at /api/health (architect-flagged round-2 regression).
      tickSucceeded = true;
      return;
    }

    await Promise.all(rows.map(async (row: any) => {
      const url = resolveBrainCallbackUrl(row.callback_url);
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "X-Source": "mailforge",
          "X-Event-Type": row.event_type,
        };
        if (process.env.BRAIN_API_KEY) headers["X-API-Key"] = process.env.BRAIN_API_KEY;
        if (row.correlation_id) headers["X-Correlation-Id"] = row.correlation_id;

        const resp = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(row.payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (resp.ok) {
          await db.update(brainCallbackOutbox)
            .set({ status: "sent", sentAt: new Date(), lastError: null })
            .where(eq(brainCallbackOutbox.id, row.id));
          recordCallbackOutcome("sent", url);
          return;
        }

        // Permanent only for the small allowlist of real client-side bugs.
        // 401 / 408 / 429 / all 5xx / network errors all retry with backoff —
        // see PERMANENT_HTTP_STATUSES rationale above.
        if (isPermanentCallbackStatus(resp.status)) {
          const errMsg = `HTTP ${resp.status} (permanent)`;
          await db.update(brainCallbackOutbox)
            .set({ status: "failed", lastError: errMsg })
            .where(eq(brainCallbackOutbox.id, row.id));
          recordCallbackOutcome("permanent_4xx", url);
          emitCallbackFailedEvent({
            outboxRowId: row.id,
            correlationId: row.correlation_id,
            eventType: row.event_type,
            callbackUrl: url,
            httpStatus: resp.status,
            attempts: row.attempts,
            lastError: errMsg,
            reason: "permanent_4xx",
          });
          return;
        }

        await scheduleRetry(row.id, row.attempts, `HTTP ${resp.status}`, url, row.event_type, row.correlation_id, resp.status);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await scheduleRetry(row.id, row.attempts, msg, url, row.event_type, row.correlation_id, null);
      }
    }));
    tickSucceeded = true;
  } catch (err) {
    console.error(`[callback-outbox] batch_error`, { error: err instanceof Error ? err.message : String(err) });
  } finally {
    isProcessing = false;
    // T-9.7 round 2: success-only beat. An exception in the try block leaves
    // tickSucceeded=false → no heartbeat refresh → /api/health goes stale.
    if (tickSucceeded) recordHeartbeat("callback_outbox");
  }
}

async function scheduleRetry(
  id: number,
  attempts: number,
  error: string,
  callbackUrl?: string,
  eventType?: string,
  correlationId?: string | null,
  httpStatus?: number | null,
): Promise<void> {
  if (attempts >= MAX_ATTEMPTS) {
    const finalErr = `${error} (max attempts ${MAX_ATTEMPTS} reached)`;
    await db.update(brainCallbackOutbox)
      .set({ status: "failed", lastError: finalErr })
      .where(eq(brainCallbackOutbox.id, id));
    if (callbackUrl) {
      recordCallbackOutcome("failed", callbackUrl);
      emitCallbackFailedEvent({
        outboxRowId: id,
        correlationId: correlationId ?? null,
        eventType: eventType ?? "unknown",
        callbackUrl,
        httpStatus: httpStatus ?? null,
        attempts,
        lastError: finalErr,
        reason: "max_attempts",
      });
    } else {
      console.warn(`[callback-outbox] max_attempts_reached id=${id} error=${error}`);
    }
    return;
  }
  if (callbackUrl) recordCallbackOutcome("retry_scheduled", callbackUrl);
  const next = new Date(Date.now() + backoffMs(attempts));
  await db.update(brainCallbackOutbox)
    .set({ nextAttemptAt: next, lastError: error })
    .where(eq(brainCallbackOutbox.id, id));
}

async function reclaimStaleProcessing(): Promise<void> {
  // Rows stuck in 'processing' (worker crashed / SIGKILLed mid-flight) — return to pending after lease expires
  try {
    const r = await db.execute<{ id: number }>(sql`
      UPDATE brain_callback_outbox
      SET status = 'pending', last_error = COALESCE(last_error, '') || ' [reclaimed_stale_lease]'
      WHERE status = 'processing' AND next_attempt_at < NOW()
      RETURNING id
    `);
    const n = (r as any).rows?.length ?? 0;
    if (n > 0) console.log(`[callback-outbox] reclaimed ${n} stale processing rows`);
  } catch (err) {
    console.warn(`[callback-outbox] reclaim_failed`, { error: err instanceof Error ? err.message : String(err) });
  }
}

async function cleanupOld(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - RETENTION_HOURS * 60 * 60 * 1000);
    await db.delete(brainCallbackOutbox).where(and(
      lt(brainCallbackOutbox.createdAt, cutoff),
      sql`${brainCallbackOutbox.status} IN ('sent','failed')`,
    ));
  } catch (err) {
    console.warn(`[callback-outbox] cleanup_failed`, { error: err instanceof Error ? err.message : String(err) });
  }
}

export function startCallbackOutboxWorker(): void {
  // T-9.7 round 2: register expected worker for /api/health liveness.
  registerExpectedWorker("callback_outbox");
  if (intervalHandle) return;
  intervalHandle = setInterval(() => { void processBatch(); }, POLL_INTERVAL_MS);
  cleanupHandle = setInterval(() => { void cleanupOld(); void reclaimStaleProcessing(); }, 60 * 1000);
  console.log(`[callback-outbox] worker started (poll=${POLL_INTERVAL_MS}ms batch=${BATCH_SIZE} max_attempts=${MAX_ATTEMPTS})`);
}

export function stopCallbackOutboxWorker(): void {
  if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
  if (cleanupHandle) { clearInterval(cleanupHandle); cleanupHandle = null; }
}
