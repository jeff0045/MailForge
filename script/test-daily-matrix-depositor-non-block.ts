/**
 * Regression: DAILY-MATRIX DEPOSITOR 90-DAY NON-BLOCK RULE (2026-06-05).
 *
 * Brain directive: a depositor (deposit_count >= 1, all brands) must NOT be removed
 * from the Daily Matrix by synthetic / consecutive-send engagement-sunset suppression.
 * They are eligible by default and may ONLY be sunset-suppressed once 90 consecutive
 * days have elapsed with zero genuine opens. Real hard bounces and genuine opt-outs
 * are handled by separate suppression paths and are out of scope here.
 *
 * This audit found ~678 depositors wrongly suppressed by `engagement_sunset` while
 * still inside the 90-day window. The fix exempts depositors in BOTH suppression
 * paths via a single source of truth (server/utils/depositor-sunset.ts). This test
 * locks those invariants so a future refactor cannot silently re-introduce the bug:
 *
 *   [A] depositorSunsetExempt() boundary logic (pure unit).
 *   [B] dispatch-time path (brain-queue-worker.ts -> checkEngagementSunset) calls
 *       depositorSunsetExempt BEFORE applying the consecutive-send thresholds.
 *   [C] nightly batch path (weekly-cron.ts -> runNightlyEngagementSuppression) applies
 *       the shared DEPOSITOR_SUNSET_SQL_GUARD and exposes the columns it needs.
 *   [D] the SQL guard's 90-day window matches the JS constant (no drift between paths).
 *
 * Pure unit test: no DB. Exits 0 on pass, 1 on any failure.
 */
import { readFileSync } from "fs";
import { join } from "path";
import {
  depositorSunsetExempt,
  NINETY_DAYS_MS,
  DEPOSITOR_SUNSET_SQL_GUARD,
  GENUINE_ENGAGEMENT_EVENT_SQL,
} from "../server/utils/depositor-sunset";

const repoRoot = process.cwd();
let failed = 0;

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error(`  FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok   ${msg}`);
  }
}

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

const NOW = Date.UTC(2026, 5, 5, 21, 0, 0); // fixed clock for determinism
const daysAgo = (d: number) => new Date(NOW - d * 24 * 60 * 60 * 1000);

// ---------------------------------------------------------------------------
console.log("[A] depositorSunsetExempt() boundary logic");

// Non-depositors are out of scope: never exempt (unchanged behavior).
assert(
  depositorSunsetExempt({ depositCount: 0, lastEngagedAt: daysAgo(400), createdAt: daysAgo(500), now: NOW }) === false,
  "non-depositor (deposit_count 0) is NOT exempt",
);

// Depositor who opened recently -> protected.
assert(
  depositorSunsetExempt({ depositCount: 1, lastEngagedAt: daysAgo(10), createdAt: daysAgo(300), now: NOW }) === true,
  "depositor opened 10 days ago -> exempt",
);
assert(
  depositorSunsetExempt({ depositCount: 1, lastEngagedAt: daysAgo(89), createdAt: daysAgo(300), now: NOW }) === true,
  "depositor opened 89 days ago -> exempt (inside window)",
);
// Boundary: 90+ days no opens -> eligible (NOT exempt).
assert(
  depositorSunsetExempt({ depositCount: 1, lastEngagedAt: daysAgo(91), createdAt: daysAgo(300), now: NOW }) === false,
  "depositor last open 91 days ago -> NOT exempt (90-day window elapsed)",
);
// Exact boundary: at precisely 90 days the depositor flips to eligible. Both the JS
// guard and the SQL guard MUST agree on this instant (see [D] parity check below).
assert(
  depositorSunsetExempt({
    depositCount: 1,
    lastEngagedAt: new Date(NOW - NINETY_DAYS_MS),
    createdAt: daysAgo(300),
    now: NOW,
  }) === false,
  "depositor at exactly 90 days -> NOT exempt (full window elapsed)",
);

// Never-engaged depositor: clock anchors on created_at.
assert(
  depositorSunsetExempt({ depositCount: 1, lastEngagedAt: null, createdAt: daysAgo(30), now: NOW }) === true,
  "never-opened depositor, account 30 days old -> exempt",
);
assert(
  depositorSunsetExempt({ depositCount: 1, lastEngagedAt: null, createdAt: daysAgo(120), now: NOW }) === false,
  "never-opened depositor, account 120 days old -> NOT exempt",
);

// Low deposit count still counts (1, 2, 3 deposits are all depositors).
assert(
  depositorSunsetExempt({ depositCount: 1, lastEngagedAt: daysAgo(5), createdAt: daysAgo(5), now: NOW }) === true,
  "single-deposit depositor is protected (low deposit count must not block)",
);

// Window constant sanity.
assert(NINETY_DAYS_MS === 90 * 24 * 60 * 60 * 1000, "NINETY_DAYS_MS equals 90 days");

// ---------------------------------------------------------------------------
console.log("[B] dispatch-time path exempts depositors before thresholds");
const bqw = read("server/services/brain-queue-worker.ts");
assert(
  /from\s+["']\.\.\/utils\/depositor-sunset["']/.test(bqw),
  "brain-queue-worker imports from ../utils/depositor-sunset",
);
const sunsetFn = bqw.slice(bqw.indexOf("async function checkEngagementSunset"));
assert(
  /depositorSunsetExempt\s*\(/.test(sunsetFn),
  "checkEngagementSunset calls depositorSunsetExempt",
);
// The exemption must run BEFORE the consecutive-send thresholds, otherwise a
// depositor could still be suppressed by the 15/30 logic.
const exemptIdx = sunsetFn.indexOf("depositorSunsetExempt");
const thresholdIdx = sunsetFn.indexOf("THRESHOLD_NEVER_ENGAGED = 15");
assert(
  exemptIdx > -1 && thresholdIdx > -1 && exemptIdx < thresholdIdx,
  "depositor exemption is evaluated before the consecutive-send thresholds",
);
assert(
  /deposit_count\s+FROM\s+contacts/.test(sunsetFn) && /created_at\s+FROM\s+contacts/.test(sunsetFn),
  "checkEngagementSunset query fetches deposit_count + created_at",
);

// ---------------------------------------------------------------------------
console.log("[C] nightly batch path applies the shared SQL guard");
const cron = read("server/services/weekly-cron.ts");
assert(
  /from\s+["']\.\.\/utils\/depositor-sunset["']/.test(cron),
  "weekly-cron imports DEPOSITOR_SUNSET_SQL_GUARD",
);
const nightlyFn = cron.slice(cron.indexOf("runNightlyEngagementSuppression"));
assert(
  /\$\{DEPOSITOR_SUNSET_SQL_GUARD\}/.test(nightlyFn),
  "nightly suppression query interpolates DEPOSITOR_SUNSET_SQL_GUARD",
);
assert(
  /c\.deposit_count/.test(nightlyFn) && /c\.created_at/.test(nightlyFn),
  "nightly query CTE exposes deposit_count + created_at for the guard",
);
// Both paths must anchor the 90-day clock on the SAME engagement predicate, so a
// bot click counts as engagement in neither (and never-set isBot counts as human in both).
assert(
  /\$\{GENUINE_ENGAGEMENT_EVENT_SQL\}/.test(nightlyFn),
  "nightly query uses the shared GENUINE_ENGAGEMENT_EVENT_SQL predicate",
);
assert(
  /\$\{GENUINE_ENGAGEMENT_EVENT_SQL\}/.test(sunsetFn),
  "dispatch query uses the shared GENUINE_ENGAGEMENT_EVENT_SQL predicate",
);
// Bot parity: the shared predicate must filter BOTH opened and clicked (no raw
// `event_type = 'clicked'` branch that would let bot clicks reset the window).
assert(
  !/event_type\s*=\s*'clicked'/.test(sunsetFn),
  "dispatch query has no unfiltered 'clicked' branch (bot clicks must not count)",
);
assert(
  /opened/.test(GENUINE_ENGAGEMENT_EVENT_SQL) &&
    /clicked/.test(GENUINE_ENGAGEMENT_EVENT_SQL) &&
    /isBot'\s*!=\s*'true'/.test(GENUINE_ENGAGEMENT_EVENT_SQL),
  "shared predicate covers opened+clicked and uses the codebase `!= 'true'` non-bot convention",
);

// ---------------------------------------------------------------------------
console.log("[D] SQL guard window matches JS constant (no drift)");
assert(
  /deposit_count\s*<\s*1/.test(DEPOSITOR_SUNSET_SQL_GUARD),
  "SQL guard exempts non-depositors via deposit_count < 1",
);
assert(
  /INTERVAL\s+'90 days'/.test(DEPOSITOR_SUNSET_SQL_GUARD),
  "SQL guard uses a 90-day window (matches NINETY_DAYS_MS)",
);
assert(
  /COALESCE\(last_engaged_at,\s*created_at\)/.test(DEPOSITOR_SUNSET_SQL_GUARD),
  "SQL guard anchors on last_engaged_at, falling back to created_at",
);
// Boundary parity: JS exempts while `now - anchor < 90d` (eligible at exactly 90d),
// so the SQL eligibility test MUST be `<=` (anchor on/older than NOW()-90d) — a bare
// `<` would protect a depositor at exactly 90d in the nightly path but not the
// dispatch path, re-introducing cross-path drift.
assert(
  /COALESCE\(last_engaged_at,\s*created_at\)\s*<=\s*NOW\(\)/.test(DEPOSITOR_SUNSET_SQL_GUARD),
  "SQL guard uses `<=` at the 90-day boundary to match the JS guard exactly",
);

// ---------------------------------------------------------------------------
if (failed === 0) {
  console.log("\nPASS: Daily-Matrix depositor 90-day non-block rule locked.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
