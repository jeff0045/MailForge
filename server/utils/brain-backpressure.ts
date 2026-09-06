/**
 * Brain push back-pressure (2026-05-15, T-OVH-52 follow-up).
 *
 * Problem: Brain occasionally dumps 10-15k items/hour into /api/v1/deliver
 * when the active fleet's per-domain caps + per-node hourly limits cap
 * sustained throughput at ~1-2k/hour. Without back-pressure, mailforge
 * accepts everything, watches it pile up in send_queue, and after 10
 * dispatch attempts marks the row 'failed' with "Throttled 10 times: No
 * sending domain available". Net effect: ~80% silent drop on a hot wave,
 * Brain has no idea.
 *
 * Fix: when the queue is dangerously deep, return HTTP 429 + Retry-After
 * so Brain holds the items in its own queue (which it already does for
 * 429 — we tested with the SES rate-limit branch) instead of mailforge
 * taking ownership and failing.
 *
 * Design notes:
 *  - Reads from getQueueHealth() ONLY — no extra DB load. queue-stats is
 *    already 5s-cached and shared with /api/health, so this adds zero
 *    queries to the hot path.
 *  - Three modes via env BRAIN_BACKPRESSURE_MODE: off (default) | log | enforce.
 *    Rollout pattern matches BRAIN_PAYLOAD_CONSISTENCY_MODE — log first to
 *    confirm the threshold is right, then flip to enforce.
 *  - Threshold: BRAIN_BACKPRESSURE_QUEUED_MAX (default 25000). Conservative
 *    — current observed max during a wave was ~22k queued; 25k means we
 *    only 429 when truly over our heads.
 *  - Retry-After: BRAIN_BACKPRESSURE_RETRY_AFTER_SEC (default 60). Brain's
 *    own retry interval for 429 is 30-120s exponential, so 60 sits in the
 *    middle and avoids thundering-herd retry.
 *  - Bypassed for non-Brain callers (only applied at /api/v1/deliver* paths
 *    which are gated by brainApiAuth, so no false positives on UI routes).
 *  - Rate-limited log: prints once per 60s while degraded, not per request,
 *    to avoid log flood during a real wave.
 *
 * NOT a substitute for raising caps when sustained demand exceeds capacity
 * — this is the "graceful refuse during a spike" valve, not a capacity
 * planner.
 */

import { getQueueHealth } from "./queue-stats";

export type BackpressureMode = "off" | "log" | "enforce";

export interface BackpressureDecision {
  block: boolean;        // true → caller should 429
  mode: BackpressureMode;
  reason?: string;       // human-readable, included in logs + 429 body
  queuedDepth: number;   // current queue depth at decision time
  threshold: number;
  retryAfterSec: number;
}

function getMode(): BackpressureMode {
  const raw = (process.env.BRAIN_BACKPRESSURE_MODE || "off").toLowerCase();
  if (raw === "log" || raw === "enforce") return raw;
  return "off";
}

function getQueuedMax(): number {
  const v = parseInt(process.env.BRAIN_BACKPRESSURE_QUEUED_MAX || "25000", 10);
  return Number.isFinite(v) && v > 0 ? v : 25000;
}

function getRetryAfterSec(): number {
  const v = parseInt(process.env.BRAIN_BACKPRESSURE_RETRY_AFTER_SEC || "60", 10);
  return Number.isFinite(v) && v > 0 ? v : 60;
}

let lastLogAt = 0;
const LOG_INTERVAL_MS = 60_000;

function rateLimitedLog(decision: BackpressureDecision): void {
  const now = Date.now();
  if (now - lastLogAt < LOG_INTERVAL_MS) return;
  lastLogAt = now;
  const verb = decision.mode === "enforce" ? "REJECT" : "WOULD-REJECT";
  console.warn(
    `[brain-backpressure] ${verb}: queue depth ${decision.queuedDepth} > threshold ${decision.threshold} ` +
    `(retry-after ${decision.retryAfterSec}s, mode=${decision.mode})`
  );
}

/**
 * Decide whether to back-pressure a single Brain push call.
 * Always safe to call — never throws, never blocks longer than a cache hit.
 * In mode='off' returns block=false unconditionally (zero-cost path).
 */
export async function shouldBackpressureBrainPush(): Promise<BackpressureDecision> {
  const mode = getMode();
  const threshold = getQueuedMax();
  const retryAfterSec = getRetryAfterSec();

  if (mode === "off") {
    return { block: false, mode, queuedDepth: 0, threshold, retryAfterSec };
  }

  let queuedDepth = 0;
  try {
    const qh = await getQueueHealth();
    queuedDepth = qh.depth.queued;
  } catch {
    // queue-stats failed — fail OPEN. Better to accept and risk a deeper
    // queue than to 429 every Brain push because the health probe is sick.
    return { block: false, mode, queuedDepth: 0, threshold, retryAfterSec };
  }

  const over = queuedDepth > threshold;
  const decision: BackpressureDecision = {
    block: over && mode === "enforce",
    mode,
    reason: over ? `queue_depth_${queuedDepth}_over_${threshold}` : undefined,
    queuedDepth,
    threshold,
    retryAfterSec,
  };
  if (over) rateLimitedLog(decision);
  return decision;
}

/** Test-only reset for the rate-limited log throttle. */
export function _resetBackpressureLogThrottle(): void {
  lastLogAt = 0;
}

/**
 * Express middleware: applies back-pressure BEFORE idempotency middleware.
 *
 * Critical ordering: idempotency (server/utils/idempotency.ts) finalizes/caches
 * any non-5xx response for 24h. If we 429 inside the route handler (after
 * idempotency claims the key), Brain retrying the SAME Idempotency-Key gets
 * the cached 429 forever — even after queue depth recovers. Architect-caught
 * 2026-05-15. Solution: run this middleware FIRST so the 429 path never
 * reaches idempotency claim, and the next retry (with the same key) is free
 * to proceed when the queue has drained.
 */
import type { Request, Response, NextFunction } from "express";

export async function brainBackpressureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const decision = await shouldBackpressureBrainPush();
    if (decision.block) {
      res
        .status(429)
        .set("Retry-After", String(decision.retryAfterSec))
        .set("X-Backpressure-Reason", decision.reason || "queue_depth")
        .json({
          accepted: false,
          retryable: true,
          reason: decision.reason,
          queuedDepth: decision.queuedDepth,
          threshold: decision.threshold,
          retryAfterSec: decision.retryAfterSec,
          hint: "mailforge send_queue is over its safe depth. Hold this item in Brain's queue and retry after Retry-After seconds. This is a transient back-pressure signal — re-submit with the same Idempotency-Key once the retry-after window elapses (no 24h sticky-cache, idempotency is bypassed for back-pressure rejections).",
        });
      return;
    }
  } catch (err) {
    // Defensive: never let this middleware block a real send because of an
    // internal failure. Log and pass through (fail OPEN).
    console.warn(
      "[brain-backpressure] middleware crashed, failing open:",
      err instanceof Error ? err.message : String(err)
    );
  }
  next();
}
