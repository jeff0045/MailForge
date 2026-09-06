/**
 * T003 / P2: failure-class taxonomy for `send_queue.status='failed'` rows.
 *
 * Pre-T003 every terminal failure landed in a single `status='failed'` bucket,
 * mixing four genuinely different operational events:
 *
 *   - failed_transport   real transport failure (network, ESP reject, max-retry
 *                        exhausted on actual send, hard bounce). The ONLY class
 *                        that belongs in the delivery-rate SLO numerator.
 *   - suppressed         recipient-side terminal (on suppression list, brand
 *                        unsubscribe, engagement sunset, contact status=
 *                        unsubscribed/bounced/complained). We deliberately did
 *                        not write to the wire. Excluded from SLO.
 *   - policy_blocked     internal-policy / data-integrity stop (missing brain
 *                        payload, campaign/contact-not-found, content filtered,
 *                        unrendered template token, promotion shield / bonus
 *                        hunter, invalid payload). We deliberately did not
 *                        write to the wire. Excluded from SLO.
 *   - capacity_expired   P1 capacity-defer hit the 6h hard cap with no capacity
 *                        ever opening up. Real infrastructure failure but
 *                        DIFFERENT from a transport failure — surfaced as its
 *                        own bucket so we can correlate against domain warmup,
 *                        OVH IP pool health, and routing rules.
 *
 * SLO numerator post-T003: `failed_transport` only.
 *
 * Same heuristic powers runtime classification (storage.updateQueueItem auto-
 * derives when status='failed' is being set with no explicit class) AND the
 * historical backfill in drizzle/migrations/manual_failure_class_20260519.sql.
 * Keeping ONE source of truth means a future maintainer who adds a new error
 * string only needs to update this file — backfill correctness follows for
 * free on the next migration replay.
 *
 * Ordering inside classifyFailure matters: most specific first.
 */
export type FailureClass =
  | "failed_transport"
  | "suppressed"
  | "policy_blocked"
  | "capacity_expired";

export const FAILURE_CLASSES: ReadonlyArray<FailureClass> = [
  "failed_transport",
  "suppressed",
  "policy_blocked",
  "capacity_expired",
];

export function classifyFailure(errorMsg: string | null | undefined): FailureClass {
  const e = (errorMsg || "").trim();
  if (!e) return "failed_transport";

  // ── capacity_expired (P1 hard-cap) ───────────────────────────────────
  // Written by handleCapacityDeferral when a row exceeds
  // CAPACITY_DEFER_MAX_AGE_SECONDS (default 6h since createdAt).
  if (/capacity_expired/i.test(e)) return "capacity_expired";

  // ── policy_blocked: internal policy / data-integrity stops ───────────
  // We never wrote to the wire — usually a Brain-side payload problem or
  // a campaign-target mismatch. Counting these in the SLO would let bad
  // input shapes mask real transport health.
  if (/missing brain payload|brain payload missing/i.test(e)) return "policy_blocked";
  if (/campaign not found|contact not found/i.test(e)) return "policy_blocked";
  if (/invalid payload/i.test(e)) return "policy_blocked";
  if (/unrendered[_ ]template[_ ]token/i.test(e)) return "policy_blocked";
  if (/content filtered/i.test(e)) return "policy_blocked";
  if (/domain[_ ]not[_ ]found/i.test(e)) return "policy_blocked";
  if (/promotion[ -]?shield|bonus[ -]?hunter|blocked bonus/i.test(e)) return "policy_blocked";

  // ── suppressed: recipient-side terminal ──────────────────────────────
  // We deliberately did not send (recipient on suppression list, brand
  // unsubscribe, engagement sunset, etc.) — correct system behavior, not
  // a failure.
  if (/recipient (domain )?(is )?suppressed/i.test(e)) return "suppressed";
  if (/globally_suppressed|brand_unsubscribed/i.test(e)) return "suppressed";
  if (/email suppressed/i.test(e)) return "suppressed";
  if (/domain suppressed/i.test(e)) return "suppressed";
  if (/unsubscribed from brand/i.test(e)) return "suppressed";
  if (/engagement[_ ]sunset/i.test(e)) return "suppressed";
  if (/contact status: (unsubscribed|bounced|complained)/i.test(e)) return "suppressed";
  // multi-node-processor.ts:1441 writes "Suppressed (<category>): <description>"
  if (/^suppressed \(/i.test(e)) return "suppressed";

  // ── failed_transport (default) ──────────────────────────────────────
  // Hard bounces, max-attempts on real sends, "Throttled N times" legacy
  // P1 fallthrough, "Failed on all nodes after N attempts", generic
  // SMTP/HTTP errors from providers.
  return "failed_transport";
}
