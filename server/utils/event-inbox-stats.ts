/**
 * B-OBS (2026-05-22): event_inbox observability.
 *
 * Why this exists: the event_inbox durable outbox (T-9.5) is the single
 * point through which every webhook/event write transits before landing
 * in `events`. If the `event-inbox-processor` worker wedges, queue depth
 * grows silently — there is no /api/health surface for it today, no
 * /api/v1/callbacks/health gauge, and the only way to spot it is to
 * `psql` the table directly. This is the same blind spot that hid the
 * May-2026 phantom 401 storm for 5 days on the callback outbox.
 *
 * This module mirrors `callback-stats.ts` semantics but with one key
 * difference: event_inbox health is ENTIRELY DB-backed. There is no
 * in-process counter — every write to the inbox is durable and survives
 * restart, so the source of truth is always the table itself. This
 * means: (1) no rolling-window noise after a restart; (2) the gauges
 * reflect actual table state, not synthetic counters; (3) cost = one
 * cheap GROUP BY per 5-second cache window.
 *
 * /api/health contract: NEVER escalates to HTTP 503. A backed-up inbox
 * is not a dispatcher problem (mailforge can still accept + send mail —
 * only post-write observability is delayed). Following the same
 * contract as callbackHealth / webhookHealth / queueHealth, this is a
 * body-flag only signal.
 *
 * Thresholds (env-tunable):
 *   EVENT_INBOX_DEPTH_WARN        — pending+processing > N (default 1000)
 *   EVENT_INBOX_OLDEST_WARN_SECONDS — oldest pending row age (default 600)
 *   EVENT_INBOX_DEAD_WARN         — terminal-dead rows (default 10)
 *
 * `degraded:true` when ANY threshold is breached. Multiple reasons are
 * surfaced via the `reasons` array (parity with queueHealth).
 */
import { db } from "../db";
import { sql } from "drizzle-orm";

const DEPTH_WARN = (() => {
  const v = parseInt(process.env.EVENT_INBOX_DEPTH_WARN || "1000", 10);
  return isFinite(v) && v > 0 ? v : 1000;
})();
const OLDEST_WARN_SECONDS = (() => {
  const v = parseInt(process.env.EVENT_INBOX_OLDEST_WARN_SECONDS || "600", 10);
  return isFinite(v) && v > 0 ? v : 600;
})();
const DEAD_WARN = (() => {
  const v = parseInt(process.env.EVENT_INBOX_DEAD_WARN || "10", 10);
  return isFinite(v) && v >= 0 ? v : 10;
})();
const CACHE_TTL_MS = 5_000;

export interface EventInboxHealth {
  degraded: boolean;
  pending: number;
  processing: number;
  dead: number;
  processedLastHour: number;
  oldestPendingAgeSeconds: number | null;
  reasons: string[];
  thresholds: {
    depthWarn: number;
    oldestWarnSeconds: number;
    deadWarn: number;
  };
}

let _cache: { ts: number; snapshot: EventInboxHealth } | null = null;

/**
 * Query the event_inbox table for current health gauges. Cached 5s so
 * aggressive health polls don't hammer the DB. Errors are caught at the
 * call site (routes.ts wraps in try/catch and falls back to a
 * degraded:false stub — the same shape queueHealth uses on DB failure).
 */
export async function getEventInboxHealth(): Promise<EventInboxHealth> {
  if (_cache && Date.now() - _cache.ts < CACHE_TTL_MS) {
    return _cache.snapshot;
  }

  // Single round-trip: one GROUP BY for status counts, one extra column
  // for the oldest pending row's age. We use FILTER (WHERE ...) to keep
  // it in one statement.
  type Row = {
    status: string;
    cnt: string;
    oldest_age_s: string | null;
  };

  // Status enum on event_inbox: 'pending' | 'processing' | 'processed' | 'dead'.
  // (See event-inbox-processor.ts L160/172 for the literals.)
  const result = await db.execute<Row>(sql`
    SELECT
      status,
      COUNT(*)::text AS cnt,
      EXTRACT(EPOCH FROM (NOW() - MIN(received_at)))::text AS oldest_age_s
    FROM event_inbox
    WHERE status IN ('pending','processing','dead')
       OR (status = 'processed' AND processed_at > NOW() - INTERVAL '1 hour')
    GROUP BY status
  `);

  const gauges: Record<string, { count: number; oldestAgeSeconds: number | null }> = {};
  for (const r of result.rows) {
    gauges[r.status] = {
      count: parseInt(r.cnt, 10),
      oldestAgeSeconds: r.oldest_age_s ? Math.round(parseFloat(r.oldest_age_s)) : null,
    };
  }

  const pending = gauges.pending?.count ?? 0;
  const processing = gauges.processing?.count ?? 0;
  const dead = gauges.dead?.count ?? 0;
  const processedLastHour = gauges.processed?.count ?? 0;
  const oldestPendingAgeSeconds = gauges.pending?.oldestAgeSeconds ?? null;

  const reasons: string[] = [];
  if (pending + processing > DEPTH_WARN) {
    reasons.push(`depth ${pending + processing} > ${DEPTH_WARN}`);
  }
  if (oldestPendingAgeSeconds !== null && oldestPendingAgeSeconds > OLDEST_WARN_SECONDS) {
    reasons.push(`oldest_pending_age_s ${oldestPendingAgeSeconds} > ${OLDEST_WARN_SECONDS}`);
  }
  if (dead > DEAD_WARN) {
    reasons.push(`dead ${dead} > ${DEAD_WARN}`);
  }

  const snapshot: EventInboxHealth = {
    degraded: reasons.length > 0,
    pending,
    processing,
    dead,
    processedLastHour,
    oldestPendingAgeSeconds,
    reasons,
    thresholds: {
      depthWarn: DEPTH_WARN,
      oldestWarnSeconds: OLDEST_WARN_SECONDS,
      deadWarn: DEAD_WARN,
    },
  };

  _cache = { ts: Date.now(), snapshot };
  return snapshot;
}

/** Test-only: bust the cache so a probe sees fresh DB state. */
export function __resetEventInboxStatsCacheForTests(): void {
  _cache = null;
}
