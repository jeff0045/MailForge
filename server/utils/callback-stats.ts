/**
 * Task #1 (post-2026-05-07): Callback-outbox observability + degraded health.
 *
 * Why this exists: the 5-day Brain → MailForge "phantom 401 storm" hid because
 * `callback-outbox-worker` only emitted `console.warn` lines on failure — there
 * was no rolling counter, no health endpoint, no alert. Brain's callback host
 * could 401 every single delivery confirmation for days and mailforge would
 * keep accepting `/api/v1/deliver` calls without surfacing the broken loop.
 *
 * This module:
 *   1. Maintains in-process rolling counters (5-minute and 1-hour windows) of
 *      callback outcomes — `sent`, `failed`, `permanent_4xx`, `retry_scheduled`
 *   2. Tracks per-host counts (so a future second consumer can't hide behind
 *      Brain's failures)
 *   3. Computes a `degraded` flag that flips ON when `failed_5m + permanent_4xx_5m
 *      >= CALLBACK_HEALTH_FAIL_MIN` AND `(failed+p4xx) / (sent+failed+p4xx) >
 *      CALLBACK_HEALTH_FAIL_RATIO`. Both thresholds required so a low-volume bad
 *      luck streak doesn't flap.
 *   4. Emits ONE rate-limited ERROR log on degraded entry (60s suppression
 *      window) and one INFO `callback_health_recovered` on exit (after 2
 *      consecutive below-threshold evaluations to prevent flap).
 *
 * State is in-process — losing it on restart is fine because the DB-side gauges
 * exposed via `/api/v1/callbacks/health` (oldest pending age, status counts in
 * the last hour) are the durable source of truth for restart recovery.
 *
 * Architectural note on `/api/health` HTTP code: callback-outbox failures do
 * NOT escalate the existing /api/health to HTTP 503. The dispatcher path is
 * still healthy when callbacks are failing (mailforge can still ACCEPT and
 * SEND mail; only the post-send notification is broken). Flipping to 503
 * would cause pm2 + LBs to stop routing inbound /api/v1/deliver calls —
 * exactly the wrong outcome. Instead `/api/health` returns HTTP 200 with a
 * `callbackHealth.degraded:true` body flag.
 */

import { createLogger } from "./structured-logger";

const log = createLogger("callback-stats");

const BUCKET_MS = 5_000;
const WINDOW_1H_BUCKETS = Math.ceil((60 * 60_000) / BUCKET_MS);

const FAIL_RATIO_THRESHOLD = (() => {
  const v = parseFloat(process.env.CALLBACK_HEALTH_FAIL_RATIO || "0.5");
  return isFinite(v) && v > 0 && v <= 1 ? v : 0.5;
})();
const FAIL_MIN_THRESHOLD = (() => {
  const v = parseInt(process.env.CALLBACK_HEALTH_FAIL_MIN || "20", 10);
  return isFinite(v) && v > 0 ? v : 20;
})();
const ALERT_RATE_LIMIT_MS = 60_000;
const REQUIRED_BELOW_TO_RECOVER = 2;

interface Bucket {
  ts: number;
  sent: number;
  failed: number;
  permanent4xx: number;
  retryScheduled: number;
}

const globalBuckets: Bucket[] = [];
const hostBuckets = new Map<string, Bucket[]>();

let degraded = false;
let consecutiveBelow = 0;
let lastErrorLogAt = 0;

function currentBucketTs(): number {
  return Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
}

function getOrCreateBucket(arr: Bucket[]): Bucket {
  const ts = currentBucketTs();
  const last = arr[arr.length - 1];
  if (last && last.ts === ts) return last;
  arr.push({ ts, sent: 0, failed: 0, permanent4xx: 0, retryScheduled: 0 });
  while (arr.length > WINDOW_1H_BUCKETS) arr.shift();
  return arr[arr.length - 1];
}

export function getHostFromUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host || "unknown";
  } catch {
    return "unknown";
  }
}

export type CallbackOutcome = "sent" | "failed" | "permanent_4xx" | "retry_scheduled";

export function recordCallbackOutcome(kind: CallbackOutcome, callbackUrl: string): void {
  const host = getHostFromUrl(callbackUrl);
  const g = getOrCreateBucket(globalBuckets);
  let arr = hostBuckets.get(host);
  if (!arr) {
    arr = [];
    hostBuckets.set(host, arr);
  }
  const h = getOrCreateBucket(arr);
  switch (kind) {
    case "sent":
      g.sent++;
      h.sent++;
      break;
    case "failed":
      g.failed++;
      h.failed++;
      break;
    case "permanent_4xx":
      g.permanent4xx++;
      h.permanent4xx++;
      break;
    case "retry_scheduled":
      g.retryScheduled++;
      h.retryScheduled++;
      break;
  }
  // Lazy host-buckets prune: keep only buckets within 1h
  if (arr.length > WINDOW_1H_BUCKETS) arr.splice(0, arr.length - WINDOW_1H_BUCKETS);
  evaluateDegraded();
}

interface Aggregate {
  sent: number;
  failed: number;
  permanent4xx: number;
  retryScheduled: number;
}

function aggregate(arr: Bucket[], windowMs: number): Aggregate {
  const cutoff = Date.now() - windowMs;
  let sent = 0, failed = 0, p4xx = 0, retry = 0;
  for (const b of arr) {
    if (b.ts >= cutoff) {
      sent += b.sent;
      failed += b.failed;
      p4xx += b.permanent4xx;
      retry += b.retryScheduled;
    }
  }
  return { sent, failed, permanent4xx: p4xx, retryScheduled: retry };
}

export interface CallbackHealthSnapshot {
  degraded: boolean;
  failRatio5m: number;
  failTotal5m: number;
  window5m: Aggregate;
  window1h: Aggregate;
  byHost: Record<string, Aggregate & { failRatio: number }>;
  thresholds: { failRatio: number; failMin: number };
}

export function getCallbackHealth(): CallbackHealthSnapshot {
  const w5 = aggregate(globalBuckets, 5 * 60_000);
  const w1h = aggregate(globalBuckets, 60 * 60_000);
  const failTotal5m = w5.failed + w5.permanent4xx;
  const total5m = w5.sent + failTotal5m;
  const failRatio5m = total5m > 0 ? failTotal5m / total5m : 0;

  const byHost: Record<string, Aggregate & { failRatio: number }> = {};
  for (const [host, arr] of Array.from(hostBuckets.entries())) {
    const a = aggregate(arr, 5 * 60_000);
    const f = a.failed + a.permanent4xx;
    const t = a.sent + f;
    byHost[host] = { ...a, failRatio: t > 0 ? f / t : 0 };
  }

  return {
    degraded,
    failRatio5m,
    failTotal5m,
    window5m: w5,
    window1h: w1h,
    byHost,
    thresholds: { failRatio: FAIL_RATIO_THRESHOLD, failMin: FAIL_MIN_THRESHOLD },
  };
}

export function isCallbackDegraded(): boolean {
  return degraded;
}

/**
 * Evaluates current 5-minute window against thresholds and updates
 * the `degraded` flag with rate-limited ERROR-on-entry and
 * REQUIRED_BELOW_TO_RECOVER consecutive-below-threshold gating on exit.
 *
 * Exported so tests can drive it deterministically.
 */
export function evaluateDegraded(): void {
  const w5 = aggregate(globalBuckets, 5 * 60_000);
  const failTotal = w5.failed + w5.permanent4xx;
  const total = w5.sent + failTotal;
  const ratio = total > 0 ? failTotal / total : 0;
  const shouldBeDegraded = failTotal >= FAIL_MIN_THRESHOLD && ratio > FAIL_RATIO_THRESHOLD;

  if (shouldBeDegraded && !degraded) {
    degraded = true;
    consecutiveBelow = 0;
    maybeAlert(ratio, failTotal, w5.sent);
  } else if (shouldBeDegraded && degraded) {
    consecutiveBelow = 0;
    // Architect-flagged round-1 fix: previously the ERROR log fired ONLY on
    // !degraded → degraded entry. A storm that lasted hours produced exactly
    // one alert and then went silent — defeating the "one alert per minute
    // during ongoing storm" intent (and re-creating the May-2026 blind spot
    // for any oncall who joined late or whose paging tool dropped the entry
    // event). Now we re-emit every ALERT_RATE_LIMIT_MS while degraded=true.
    maybeAlert(ratio, failTotal, w5.sent);
  } else if (!shouldBeDegraded && degraded) {
    consecutiveBelow++;
    if (consecutiveBelow >= REQUIRED_BELOW_TO_RECOVER) {
      degraded = false;
      consecutiveBelow = 0;
      log.info("callback_health_recovered", {
        failRatio5m: Number(ratio.toFixed(3)),
        failTotal5m: failTotal,
        sent5m: w5.sent,
      });
    }
  } else {
    consecutiveBelow = 0;
  }
}

function maybeAlert(ratio: number, failTotal: number, sent5m: number): void {
  const now = Date.now();
  if (now - lastErrorLogAt < ALERT_RATE_LIMIT_MS) return;
  log.error("callback_health_degraded", {
    failRatio5m: Number(ratio.toFixed(3)),
    failTotal5m: failTotal,
    sent5m,
    thresholdRatio: FAIL_RATIO_THRESHOLD,
    thresholdMin: FAIL_MIN_THRESHOLD,
  });
  lastErrorLogAt = now;
  alertEmittedCountForTests++;
}

/** Test-only: read the alert timestamp to verify cadence under sustained degradation. */
export function __getLastErrorLogAtForTests(): number {
  return lastErrorLogAt;
}

/** Test-only: rewind the alert-rate-limit clock so a test can simulate >60s elapsed. */
export function __setLastErrorLogAtForTests(ts: number): void {
  lastErrorLogAt = ts;
}

/**
 * Emits a structured `callback_failed` event when an outbox row transitions
 * to terminal-fail (max-attempts-reached OR permanent 4xx). Replaces the
 * prior `console.warn` so observability tooling can grep on a stable shape.
 */
export function emitCallbackFailedEvent(args: {
  outboxRowId: number;
  correlationId: string | null;
  eventType: string;
  callbackUrl: string;
  httpStatus: number | null;
  attempts: number;
  lastError: string;
  reason: "max_attempts" | "permanent_4xx";
}): void {
  const callbackHost = getHostFromUrl(args.callbackUrl);
  log.warn("callback_failed", {
    outboxRowId: args.outboxRowId,
    correlationId: args.correlationId ?? undefined,
    eventType: args.eventType,
    callbackHost,
    httpStatus: args.httpStatus,
    attempts: args.attempts,
    lastError: args.lastError,
    reason: args.reason,
  });

  // Architect round-2 fix: emit a `failed` transition into the trace-corridor
  // for the same correlationId so the per-message corridor view shows the
  // terminal callback failure alongside the dispatch transitions. Without
  // this the corridor for a delivered-but-callback-failed message ends at
  // `sent` and there's no breadcrumb explaining why Brain never got the
  // notification. Lazy-imported to avoid a circular dep (trace-corridor →
  // structured-logger ← callback-stats).
  if (args.correlationId) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { traceCorridor } = require("../services/trace-corridor") as typeof import("../services/trace-corridor");
      traceCorridor.recordTransition(args.correlationId, "failed", {
        callbackUrl: args.callbackUrl,
        error: args.lastError,
        metadata: {
          source: "callback_outbox",
          reason: args.reason,
          callbackHost,
          httpStatus: args.httpStatus,
          attempts: args.attempts,
          eventType: args.eventType,
          outboxRowId: args.outboxRowId,
        },
      });
    } catch (err) {
      // Trace-corridor is in-memory + best-effort; never fail the alert path.
      log.warn("trace_corridor_record_failed", {
        correlationId: args.correlationId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export function __resetForTests(): void {
  globalBuckets.length = 0;
  hostBuckets.clear();
  degraded = false;
  consecutiveBelow = 0;
  lastErrorLogAt = 0;
  alertEmittedCountForTests = 0;
}

let alertEmittedCountForTests = 0;
export function __getAlertCountForTests(): number {
  return alertEmittedCountForTests;
}
