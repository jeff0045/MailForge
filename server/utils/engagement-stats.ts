/**
 * T-OVH-20: Engagement-only OVH lane — observability counters.
 *
 * Why this exists: T-OVH-20 widens the engagement window from 14d to
 * `opened ≥1 in 30d OR clicked ≥1 in 90d` (with bot-open filtering).
 * The acceptance criterion is "per-IP open % rises measurably within 7
 * days." That requires a counter we can poll, not a grep across pino
 * logs. This module is the smaller cousin of `callback-stats.ts`:
 * in-process, lossy on restart (which is fine — the SLI is a daily
 * trend, not a 5-min health gate), and exposed via
 * `/api/v1/ovh/engagement-gate/stats`.
 *
 * Outcomes counted at the dispatch gate
 * (multi-node-processor.ts deliverFromBrain, ~L1925):
 *   - allowed_engaged       : SMTP candidate kept (recipient is engaged)
 *   - skipped_unengaged     : SMTP candidate dropped (engaged=false AND
 *                             API providers were available — the spec's
 *                             "cold → SES" behaviour)
 *   - fallback_no_api       : SMTP candidate kept despite engaged=false
 *                             because no API providers were in the pool
 *                             (we'd rather send via OVH than not send)
 *   - allowed_no_contact_id : payload arrived without contactId so we
 *                             can't gate (Brain tags every send so this
 *                             should be near-zero — spike = Brain bug)
 *   - cache_hits / db_lookups : SQL load amortization sanity-check
 *
 * NOTE: this counter sits ON the SMTP candidate evaluation, not on the
 * total dispatch. A single dispatch can iterate multiple SMTP nodes for
 * the same recipient — each iteration increments. That's intentional:
 * it lets us see "how often did an SMTP node get filtered" not "how
 * often did a recipient go to API". Aggregate-by-recipient would need
 * a separate counter; not needed for the 7-day trend SLI.
 */

const counters = {
  allowed_engaged: 0,
  skipped_unengaged: 0,
  fallback_no_api: 0,
  allowed_no_contact_id: 0,
  cache_hits: 0,
  db_lookups: 0,
};

const startedAt = Date.now();

export function recordEngagementOutcome(outcome: keyof typeof counters): void {
  counters[outcome]++;
}

export function getEngagementGateStats() {
  const totalGated =
    counters.allowed_engaged + counters.skipped_unengaged + counters.fallback_no_api;
  const totalEvaluated = totalGated + counters.allowed_no_contact_id;
  const skipRatio = totalGated > 0 ? counters.skipped_unengaged / totalGated : 0;
  const cacheTotal = counters.cache_hits + counters.db_lookups;
  const cacheHitRatio = cacheTotal > 0 ? counters.cache_hits / cacheTotal : 0;
  return {
    counters: { ...counters },
    derived: {
      totalEvaluated,
      totalGated,
      skipRatio: Number(skipRatio.toFixed(4)),
      cacheHitRatio: Number(cacheHitRatio.toFixed(4)),
    },
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    sinceProcessStart: true,
  };
}

export function _resetEngagementStatsForTests(): void {
  for (const k of Object.keys(counters) as Array<keyof typeof counters>) {
    counters[k] = 0;
  }
}
