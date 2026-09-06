/**
 * Task #14: Inbound webhook observability + degraded health.
 *
 * Why this exists: the May-2026 Mailgun "phantom 403 storm" went undetected
 * for 5+ days because nothing alarmed when inbound provider webhooks returned
 * non-2xx en masse. Pixel-based opens kept the dashboards looking plausible,
 * masking the loss of `delivered`/`opened`/`clicked` events from Mailgun.
 *
 * This is the inbound mirror of `callback-stats.ts` (which covers OUTBOUND
 * Brain callbacks). Same pattern, same anti-flap, same JSON gauges:
 *   1. In-process rolling counters (5min + 1h) of inbound webhook outcomes
 *      bucketed per provider — `success` (2xx) vs `clientError` (4xx) vs
 *      `serverError` (5xx).
 *   2. Per-provider isolation so a single bad provider can't hide behind
 *      another's healthy traffic AND so the global view still trips.
 *   3. `degraded` flag flips ON when `(clientErr+serverErr)_5m >= MIN`
 *      AND `(clientErr+serverErr)/total_5m > RATIO`. Both required so
 *      a low-volume bad-luck streak doesn't flap.
 *   4. Rate-limited ERROR log on degraded entry AND every 60s while still
 *      degraded (mirrors callback-stats round-1 fix — entry-only would
 *      re-create the 5-day blind spot for any oncall who joined late).
 *   5. Recovery requires REQUIRED_BELOW_TO_RECOVER consecutive
 *      below-threshold evaluations (anti-flap).
 *
 * State is in-process — losing it on restart is fine because mailforge runs
 * single-instance on OVH PM2 and a restart resets the alarm too.
 *
 * Architectural note on `/api/health` HTTP code: inbound webhook failures
 * do NOT escalate /api/health to HTTP 503. The dispatcher path is still
 * healthy when webhooks are failing (mailforge can still ACCEPT and SEND
 * mail; only the post-send provider-callback ingestion is broken).
 * Flipping to 503 would cause pm2/LBs to stop routing inbound /api/v1/deliver
 * — exactly the wrong outcome. Surface as `webhookHealth.degraded:true`
 * in the body instead.
 */

import { createLogger } from "./structured-logger";

const log = createLogger("webhook-stats");

const BUCKET_MS = 5_000;
const WINDOW_1H_BUCKETS = Math.ceil((60 * 60_000) / BUCKET_MS);

const FAIL_RATIO_THRESHOLD = (() => {
  const v = parseFloat(process.env.WEBHOOK_HEALTH_FAIL_RATIO || "0.5");
  return isFinite(v) && v > 0 && v <= 1 ? v : 0.5;
})();
const FAIL_MIN_THRESHOLD = (() => {
  const v = parseInt(process.env.WEBHOOK_HEALTH_FAIL_MIN || "20", 10);
  return isFinite(v) && v > 0 ? v : 20;
})();
const ALERT_RATE_LIMIT_MS = 60_000;
const REQUIRED_BELOW_TO_RECOVER = 2;

export type WebhookProvider = "mailgun" | "sendgrid" | "ses" | "unknown";

interface Bucket {
  ts: number;
  success: number;
  clientError: number;
  serverError: number;
}

const globalBuckets: Bucket[] = [];
const providerBuckets = new Map<WebhookProvider, Bucket[]>();

let degraded = false;
let consecutiveBelow = 0;
let lastErrorLogAt = 0;
let alertEmittedCountForTests = 0;

function currentBucketTs(): number {
  return Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS;
}

function getOrCreateBucket(arr: Bucket[]): Bucket {
  const ts = currentBucketTs();
  const last = arr[arr.length - 1];
  if (last && last.ts === ts) return last;
  arr.push({ ts, success: 0, clientError: 0, serverError: 0 });
  while (arr.length > WINDOW_1H_BUCKETS) arr.shift();
  return arr[arr.length - 1];
}

/**
 * Bucket an HTTP response status into one of the three outcome categories.
 * 2xx → success. 4xx → clientError (signature/auth/replay rejects — the
 * "phantom 403" class). 5xx → serverError (handler crashed, DB down etc.).
 * 1xx/3xx are ignored — webhook providers do not use those.
 */
export function categorizeStatus(status: number): "success" | "clientError" | "serverError" | "ignore" {
  if (status >= 200 && status < 300) return "success";
  if (status >= 400 && status < 500) return "clientError";
  if (status >= 500 && status < 600) return "serverError";
  return "ignore";
}

export function recordWebhookOutcome(provider: WebhookProvider, status: number): void {
  const cat = categorizeStatus(status);
  if (cat === "ignore") return;
  const g = getOrCreateBucket(globalBuckets);
  let arr = providerBuckets.get(provider);
  if (!arr) {
    arr = [];
    providerBuckets.set(provider, arr);
  }
  const p = getOrCreateBucket(arr);
  if (cat === "success") {
    g.success++;
    p.success++;
  } else if (cat === "clientError") {
    g.clientError++;
    p.clientError++;
  } else {
    g.serverError++;
    p.serverError++;
  }
  if (arr.length > WINDOW_1H_BUCKETS) arr.splice(0, arr.length - WINDOW_1H_BUCKETS);
  evaluateDegraded();
}

interface Aggregate {
  success: number;
  clientError: number;
  serverError: number;
}

function aggregate(arr: Bucket[], windowMs: number): Aggregate {
  const cutoff = Date.now() - windowMs;
  let success = 0, clientError = 0, serverError = 0;
  for (const b of arr) {
    if (b.ts >= cutoff) {
      success += b.success;
      clientError += b.clientError;
      serverError += b.serverError;
    }
  }
  return { success, clientError, serverError };
}

export interface WebhookHealthSnapshot {
  degraded: boolean;
  failRatio5m: number;
  failTotal5m: number;
  window5m: Aggregate;
  window1h: Aggregate;
  byProvider: Record<string, Aggregate & { failRatio: number; failTotal: number }>;
  thresholds: { failRatio: number; failMin: number };
}

export function getWebhookHealth(): WebhookHealthSnapshot {
  const w5 = aggregate(globalBuckets, 5 * 60_000);
  const w1h = aggregate(globalBuckets, 60 * 60_000);
  const failTotal5m = w5.clientError + w5.serverError;
  const total5m = w5.success + failTotal5m;
  const failRatio5m = total5m > 0 ? failTotal5m / total5m : 0;

  const byProvider: Record<string, Aggregate & { failRatio: number; failTotal: number }> = {};
  for (const [provider, arr] of Array.from(providerBuckets.entries())) {
    const a = aggregate(arr, 5 * 60_000);
    const f = a.clientError + a.serverError;
    const t = a.success + f;
    byProvider[provider] = { ...a, failTotal: f, failRatio: t > 0 ? f / t : 0 };
  }

  return {
    degraded,
    failRatio5m,
    failTotal5m,
    window5m: w5,
    window1h: w1h,
    byProvider,
    thresholds: { failRatio: FAIL_RATIO_THRESHOLD, failMin: FAIL_MIN_THRESHOLD },
  };
}

export function isWebhookDegraded(): boolean {
  return degraded;
}

/**
 * Evaluate current 5-minute window and update the degraded flag.
 * Re-emits the ERROR alert every ALERT_RATE_LIMIT_MS while still degraded
 * (mirrors the callback-stats round-1 fix that closed the "alert fires once
 * then goes silent" blind spot).
 *
 * Exported so tests can drive it deterministically.
 */
export function evaluateDegraded(): void {
  const w5 = aggregate(globalBuckets, 5 * 60_000);
  const failTotal = w5.clientError + w5.serverError;
  const total = w5.success + failTotal;
  const ratio = total > 0 ? failTotal / total : 0;
  const shouldBeDegraded = failTotal >= FAIL_MIN_THRESHOLD && ratio > FAIL_RATIO_THRESHOLD;

  if (shouldBeDegraded && !degraded) {
    degraded = true;
    consecutiveBelow = 0;
    maybeAlert(ratio, failTotal, w5.success);
  } else if (shouldBeDegraded && degraded) {
    consecutiveBelow = 0;
    maybeAlert(ratio, failTotal, w5.success);
  } else if (!shouldBeDegraded && degraded) {
    consecutiveBelow++;
    if (consecutiveBelow >= REQUIRED_BELOW_TO_RECOVER) {
      degraded = false;
      consecutiveBelow = 0;
      log.info("webhook_health_recovered", {
        failRatio5m: Number(ratio.toFixed(3)),
        failTotal5m: failTotal,
        success5m: w5.success,
      });
    }
  } else {
    consecutiveBelow = 0;
  }
}

function maybeAlert(ratio: number, failTotal: number, success5m: number): void {
  const now = Date.now();
  if (now - lastErrorLogAt < ALERT_RATE_LIMIT_MS) return;
  // Per-provider breakdown so the on-call sees WHICH provider is the culprit
  // (the phantom-403 storm was Mailgun-only; SES + SendGrid kept flowing).
  const perProvider: Record<string, { fail: number; success: number; ratio: number }> = {};
  for (const [provider, arr] of Array.from(providerBuckets.entries())) {
    const a = aggregate(arr, 5 * 60_000);
    const f = a.clientError + a.serverError;
    const t = a.success + f;
    if (t > 0) {
      perProvider[provider] = {
        fail: f,
        success: a.success,
        ratio: Number((t > 0 ? f / t : 0).toFixed(3)),
      };
    }
  }
  log.error("webhook_health_degraded", {
    failRatio5m: Number(ratio.toFixed(3)),
    failTotal5m: failTotal,
    success5m,
    thresholdRatio: FAIL_RATIO_THRESHOLD,
    thresholdMin: FAIL_MIN_THRESHOLD,
    byProvider: perProvider,
  });
  lastErrorLogAt = now;
  alertEmittedCountForTests++;
}

/** Test-only: read the alert timestamp to verify cadence. */
export function __getLastErrorLogAtForTests(): number {
  return lastErrorLogAt;
}

/** Test-only: rewind the alert-rate-limit clock. */
export function __setLastErrorLogAtForTests(ts: number): void {
  lastErrorLogAt = ts;
}

export function __getAlertCountForTests(): number {
  return alertEmittedCountForTests;
}

export function __resetForTests(): void {
  globalBuckets.length = 0;
  providerBuckets.clear();
  degraded = false;
  consecutiveBelow = 0;
  lastErrorLogAt = 0;
  alertEmittedCountForTests = 0;
}

/**
 * Map an inbound request URL path to a webhook provider. Accepts BOTH the
 * full path (`/api/webhooks/mailgun`) and the mounted-relative path that
 * Express exposes inside `app.use("/api/webhooks", fn)` middleware
 * (`/mailgun`). The middleware in `server/api/webhooks/index.ts` calls
 * this with `req.path` which, depending on Express's mount semantics,
 * may be either form — supporting both prevents the silent-stats class
 * of regression where outcomes never record because the prefix doesn't
 * match. Returns "unknown" for paths that don't match.
 */
export function providerFromPath(path: string): WebhookProvider {
  if (
    path.startsWith("/api/webhooks/mailgun") ||
    path === "/mailgun" ||
    path.startsWith("/mailgun/") ||
    path.startsWith("/mailgun?")
  ) return "mailgun";
  if (
    path.startsWith("/api/webhooks/sendgrid") ||
    path === "/sendgrid" ||
    path.startsWith("/sendgrid/") ||
    path.startsWith("/sendgrid?")
  ) return "sendgrid";
  if (
    path.startsWith("/api/webhooks/ses") ||
    path === "/ses" ||
    path.startsWith("/ses/") ||
    path.startsWith("/ses?")
  ) return "ses";
  return "unknown";
}
