import { db } from "../db";
import { sql } from "drizzle-orm";

/**
 * Audit fix #2 (2026-05-13): send-queue health observability.
 *
 * Mirrors the shape of callback-stats / webhook-stats so /api/health can
 * surface queue saturation and stuck-message symptoms without a separate
 * monitoring path. Like the other two, it is body-flag-only — it does NOT
 * escalate the HTTP response to 503, because a deep queue does not mean
 * the dispatcher is dead (it usually means the dispatcher is doing its
 * job under load). 503 would cause pm2/LB to stop routing /api/v1/deliver,
 * which would only deepen the queue.
 *
 * Caches for 5s (matches /api/v1/callbacks/health) so a watchdog hitting
 * /api/health every minute does not hammer the DB. The query is small
 * (indexed scan on send_queue.status) but on a 6.4 GB table we still
 * want to coalesce.
 *
 * "Degraded" thresholds (overridable via env):
 *   - queue depth > QUEUE_HEALTH_DEPTH_WARN (default 50000)
 *   - oldest queued message age > QUEUE_HEALTH_OLDEST_WARN_SECONDS (default 1800)
 *   - failed count in last hour > QUEUE_HEALTH_FAILED_WARN (default 500)
 * `degraded=true` if ANY threshold is breached. Operator can tighten via env
 * without code change.
 */

export interface QueueHealth {
  degraded: boolean;
  depth: {
    queued: number;
    processing: number;
    /**
     * Total failed in last 1h (sum of all classes). Kept for back-compat with
     * pre-T003 dashboards & the existing QUEUE_HEALTH_FAILED_WARN threshold.
     */
    failed1h: number;
    /**
     * T003 / P2 (2026-05-19): failed_1h broken out by `failure_class`. Real
     * SLO denominator is `failedByClass.failed_transport` — the other three
     * (suppressed, policy_blocked, capacity_expired) are deliberate skips or
     * a P1 escape valve, NOT transport failures. Watch dashboards SHOULD
     * graph these separately so a flood of capacity_expired or suppression
     * activity is visible without inflating the transport-failure metric.
     */
    failedByClass: {
      failed_transport: number;
      suppressed: number;
      policy_blocked: number;
      capacity_expired: number;
      unclassified: number; // rows written before T003 backfill (should drift to 0)
    };
  };
  oldestQueuedAgeSeconds: number | null;
  thresholds: {
    depthWarn: number;
    oldestWarnSeconds: number;
    failedWarn: number;
  };
  reasons: string[];
  asOf: string;
}

const CACHE_TTL_MS = 5_000;
let cached: { value: QueueHealth; ts: number } | null = null;
let inFlight: Promise<QueueHealth> | null = null;

function thresholds() {
  return {
    depthWarn: parseInt(process.env.QUEUE_HEALTH_DEPTH_WARN || "50000", 10),
    oldestWarnSeconds: parseInt(process.env.QUEUE_HEALTH_OLDEST_WARN_SECONDS || "1800", 10),
    failedWarn: parseInt(process.env.QUEUE_HEALTH_FAILED_WARN || "500", 10),
  };
}

async function compute(): Promise<QueueHealth> {
  const t = thresholds();
  // Single round-trip: aggregate counts + oldest queued age in one query.
  // Uses partial-index-friendly predicates (status='queued' / 'processing'
  // are the only states that need fast scan; failed is a 1h window).
  let queued = 0;
  let processing = 0;
  let failed1h = 0;
  let oldestQueuedAgeSeconds: number | null = null;
  let failedByClass = {
    failed_transport: 0,
    suppressed: 0,
    policy_blocked: 0,
    capacity_expired: 0,
    unclassified: 0,
  };
  try {
    // Architect-review fix: the original single aggregate scanned the
    // entire send_queue table (6.4 GB) every 5s when paired with
    // MIN(scheduled_send_time) FILTER (...). Splitting into 3 separate
    // small queries each hits the supporting index on `status` directly
    // (or the partial index added in manual_perf_indexes_20260513.sql)
    // and lets Postgres skip work for empty status buckets. Wrapped in
    // Promise.all so all three run concurrently on the pool. Total time
    // dominated by the largest single index scan (typically the
    // 'queued' bucket).
    const [counts, oldest, failed] = await Promise.all([
      db.execute(sql`
        SELECT status, COUNT(*)::bigint AS n
          FROM send_queue
         WHERE status IN ('queued', 'processing')
         GROUP BY status
      `),
      db.execute(sql`
        SELECT EXTRACT(EPOCH FROM (NOW() - scheduled_send_time))::bigint AS age_s
          FROM send_queue
         WHERE status = 'queued' AND scheduled_send_time IS NOT NULL
         ORDER BY scheduled_send_time ASC
         LIMIT 1
      `),
      db.execute(sql`
        SELECT
          COALESCE(failure_class, 'unclassified') AS klass,
          COUNT(*)::bigint AS n
          FROM send_queue
         WHERE status = 'failed'
           AND COALESCE(sent_at, scheduled_send_time) > NOW() - INTERVAL '1 hour'
         GROUP BY COALESCE(failure_class, 'unclassified')
      `),
    ]);
    for (const row of (((counts as any).rows) || []) as Array<{ status: string; n: string | number }>) {
      const n = Number(row.n || 0);
      if (row.status === 'queued') queued = n;
      else if (row.status === 'processing') processing = n;
    }
    const oldestRow = (((oldest as any).rows) || [])[0] as { age_s?: string | number } | undefined;
    if (oldestRow && oldestRow.age_s != null) {
      oldestQueuedAgeSeconds = Number(oldestRow.age_s);
    }
    // T003 / P2: split failed1h into the 4 taxonomy buckets + 'unclassified'
    // (the latter should drift to 0 once the historical-backfill migration is
    // applied and stays at 0 because runtime auto-derives at storage edge).
    for (const row of (((failed as any).rows) || []) as Array<{ klass: string; n: string | number }>) {
      const n = Number(row.n || 0);
      const k = row.klass as keyof typeof failedByClass;
      if (k in failedByClass) failedByClass[k] = n;
      failed1h += n;
    }
  } catch (e) {
    // If the query fails (statement timeout, etc.) we do NOT want
    // /api/health to fail — the queue health probe is informational. Log
    // and return a "unknown but not degraded" response.
    console.warn("[queue-stats] compute failed:", e instanceof Error ? e.message : String(e));
  }

  const reasons: string[] = [];
  if (queued > t.depthWarn) reasons.push(`queue_depth_${queued}_over_${t.depthWarn}`);
  if (oldestQueuedAgeSeconds != null && oldestQueuedAgeSeconds > t.oldestWarnSeconds) {
    reasons.push(`oldest_queued_${oldestQueuedAgeSeconds}s_over_${t.oldestWarnSeconds}s`);
  }
  if (failed1h > t.failedWarn) reasons.push(`failed_1h_${failed1h}_over_${t.failedWarn}`);

  return {
    degraded: reasons.length > 0,
    depth: { queued, processing, failed1h, failedByClass },
    oldestQueuedAgeSeconds,
    thresholds: t,
    reasons,
    asOf: new Date().toISOString(),
  };
}

export async function getQueueHealth(): Promise<QueueHealth> {
  const now = Date.now();
  if (cached && now - cached.ts < CACHE_TTL_MS) return cached.value;
  if (inFlight) return inFlight;
  inFlight = compute().then(value => {
    cached = { value, ts: Date.now() };
    inFlight = null;
    return value;
  }).catch(e => {
    inFlight = null;
    throw e;
  });
  return inFlight;
}
