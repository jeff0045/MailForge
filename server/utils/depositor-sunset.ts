/**
 * DAILY-MATRIX DEPOSITOR 90-DAY NON-BLOCK RULE (Brain directive, 2026-06-05)
 *
 * A depositor (deposit_count >= 1, all brands) must NOT be removed from the Daily
 * Matrix email by synthetic / consecutive-send engagement-sunset suppression.
 * Eligibility is the default state. A depositor may only become sunset-eligible
 * after 90 CONSECUTIVE days with zero genuine opens (removal condition #3). Real
 * hard bounces and genuine opt-outs are handled elsewhere (bounce/complaint/
 * unsubscribe suppression) and are unaffected by this module.
 *
 * This file is the single source of truth for the 90-day window so the dispatch-time
 * path (server/services/brain-queue-worker.ts -> checkEngagementSunset) and the
 * nightly batch path (server/services/weekly-cron.ts -> runNightlyEngagementSuppression)
 * cannot drift apart.
 */

export const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Returns TRUE when a depositor is still inside the 90-day protection window and
 * must therefore be EXEMPT from engagement-sunset suppression.
 *
 * Clock anchor: the depositor's last genuine (non-bot) open/click. If they have
 * never engaged, the account creation timestamp is used as the anchor (proxy for
 * reactivation) so a freshly-onboarded depositor cannot be sunset before the
 * 90-day window has elapsed.
 *
 * Non-depositors (deposit_count < 1) are out of scope for this rule and always
 * return false, preserving the existing consecutive-send sunset behavior for them.
 */
export function depositorSunsetExempt(params: {
  depositCount: number;
  lastEngagedAt: Date | null;
  createdAt: Date | null;
  now?: number;
}): boolean {
  const { depositCount, lastEngagedAt, createdAt } = params;
  if (!Number.isFinite(depositCount) || depositCount < 1) return false;

  const now = params.now ?? Date.now();
  const hasEngaged = lastEngagedAt instanceof Date && lastEngagedAt.getTime() > 0;
  const anchorMs = hasEngaged
    ? lastEngagedAt!.getTime()
    : createdAt instanceof Date
      ? createdAt.getTime()
      : now;

  return now - anchorMs < NINETY_DAYS_MS;
}

/**
 * SQL predicate form of the same rule for set-based (batch) suppression jobs.
 *
 * Evaluates to TRUE when a row is ELIGIBLE for engagement-sunset suppression:
 *   - non-depositors (deposit_count < 1): always eligible (unchanged behavior), OR
 *   - depositors: only once 90+ days have elapsed since their last genuine open
 *     (COALESCE to created_at when never engaged).
 *
 * The surrounding query MUST expose these columns (unqualified or alias-resolvable):
 *   deposit_count, last_engaged_at, created_at.
 *
 * Boundary parity with the JS guard: depositorSunsetExempt() exempts while
 * `now - anchor < 90d`, i.e. a depositor becomes eligible once a FULL 90 days have
 * elapsed (>= 90d). The SQL therefore uses `<=` (anchor on/older than NOW()-90d)
 * so the dispatch-time and nightly-batch paths flip at the exact same instant.
 */
export const DEPOSITOR_SUNSET_SQL_GUARD =
  "(deposit_count < 1 OR COALESCE(last_engaged_at, created_at) <= NOW() - INTERVAL '90 days')";

/**
 * Single source of truth for what counts as a GENUINE engagement event when
 * anchoring the 90-day window. opened/clicked only, and non-bot for BOTH (a bot
 * click is no more genuine than a bot open). Uses the codebase-wide `!= 'true'`
 * convention (see server/storage.ts) so any non-'true' isBot value — including
 * NULL — is treated as human.
 *
 * The surrounding query MUST alias the events table as `e`.
 */
export const GENUINE_ENGAGEMENT_EVENT_SQL =
  "e.event_type IN ('opened','clicked') AND (e.meta->>'isBot' IS NULL OR e.meta->>'isBot' != 'true')";
