/**
 * Regression guard: predictive per-user send time must stay (a) OFF by default,
 * (b) learn only from GENUINE engagement (never bot/MPP opens), (c) fall back to
 * the campaign target hour when a contact lacks signal, and (d) never bypass the
 * one-send-per-day dedup. This is a production hot path (the timezone-aware
 * scheduler), so the flag-off path must remain byte-for-byte today's behavior.
 *
 * Mixes a static source-grep (catches a regression before deploy) with a small
 * runtime check of the pure hour-selection logic (no DB).
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-predictive-send-time]");

const mod = readFileSync(resolve("server/utils/predictive-send-time.ts"), "utf8");
const sched = readFileSync(resolve("server/services/campaign-scheduler.ts"), "utf8");

// 1. Default OFF: enabled only when the env var is the literal string "true".
if (!/process\.env\.PREDICTIVE_SEND_TIME\s*===\s*["']true["']/.test(mod)) {
  fail(`predictive send time must be OFF unless PREDICTIVE_SEND_TIME === "true"`);
} else ok(`flag defaults OFF (opt-in via PREDICTIVE_SEND_TIME="true")`);

// 2. Genuine engagement only — clicks always, opens only when human/not-bot.
if (!/event_type = 'clicked'/.test(mod) || !/event_type = 'opened'/.test(mod)) {
  fail(`prediction query must consider clicked and opened events`);
} else ok(`prediction considers clicked + opened events`);
if (!/openType.{0,40}human/s.test(mod) || !/isBot/.test(mod)) {
  fail(`opens must be filtered to human/non-bot (no MPP/bot opens poisoning the model)`);
} else ok(`bot/MPP opens excluded from the learned send time`);

// 3. Insufficient signal falls back to the supplied campaign hour.
if (!/total < minEvents[\s\S]{0,80}hasData: false/.test(mod)) {
  fail(`contacts below the min-events threshold must fall back (hasData: false)`);
} else ok(`low-signal contacts fall back to the campaign target hour`);

// 4. Scheduler integration is flag-gated and preserves per-day dedup + no-drop.
if (!/isPredictiveSendTimeEnabled\(\)/.test(sched)) {
  fail(`scheduler must gate the predictive path behind isPredictiveSendTimeEnabled()`);
} else ok(`scheduler predictive path is flag-gated`);
// Dedup was refactored from the per-contact wasContactQueuedToday N+1 to a
// batch set (getContactIdsQueuedToday + Set membership) — semantics identical;
// test-scheduler-no-per-contact-dedup enforces the batch form stays.
if (!/getContactIdsQueuedToday\(\s*campaign\.id\s*\)/.test(sched) ||
    !/alreadyQueuedIds\.has\(\s*contact\.id\s*\)\s*\)\s*continue/.test(sched)) {
  fail(`scheduler must still dedup one-send-per-day (batch getContactIdsQueuedToday + Set membership skip)`);
} else ok(`one-send-per-day dedup preserved (batch set form)`);
// no-drop clamp: a preferred hour outside the window reverts to the target hour.
if (!/desiredHour\s*=\s*targetHour/.test(sched)) {
  fail(`out-of-window preferred hours must clamp back to targetHour (never drop a contact)`);
} else ok(`out-of-window preference clamps to target hour (no dropped contacts)`);
// no-drop gate: queue at the first processed hour AT OR AFTER the preferred hour
// (>=), never an exact-hour match that could drop a contact on a missed tick.
if (!/localHour\s*<\s*desiredHour\)\s*continue/.test(sched)) {
  fail(`predictive gate must use 'localHour < desiredHour' (queue at first hour >= preferred; no drops)`);
} else ok(`no-drop gate: contact queued at first processed hour >= preferred`);
// safe fallback: a failed prediction lookup must NOT process an expanded-window
// hour (which would queue the whole cohort at the wrong hour).
if (!/admittedByPredictiveWindow/.test(sched) || !/predictions === null && admittedByPredictiveWindow/.test(sched)) {
  fail(`failed prediction lookup must skip predictive-window-only hours (no wrong-hour mass-queue)`);
} else ok(`failed lookup safely skips expanded-window hours`);

// 5. Module safety: parameterized id query (no string-built SQL) + bounded cache.
if (/sql\.raw/.test(mod)) {
  fail(`predictive query must not build SQL via sql.raw (use bound parameters)`);
} else ok(`contact-id query uses bound parameters (no sql.raw string building)`);
if (!/MAX_CACHE_ENTRIES/.test(mod) || !/cache\.delete\(/.test(mod)) {
  fail(`in-memory cache must be bounded with eviction (MAX_CACHE_ENTRIES + delete)`);
} else ok(`prediction cache is bounded (eviction on cap)`);
// tz-aware cache key: a prediction is the modal LOCAL hour for a specific
// timezone, so the cache key must include tz (and minEvents), never contactId
// alone — otherwise a contact resolved under tz A serves a wrong hour for tz B.
if (!/cacheKey\([^)]*tz/.test(mod) || !/Map<string,\s*CacheEntry>/.test(mod)) {
  fail(`prediction cache key must include timezone (Map<string, CacheEntry> + cacheKey(.., tz, ..))`);
} else ok(`cache key is timezone-aware (no cross-tz reuse)`);

// 6. Runtime check of the pure selection logic (no DB).
(async () => {
  const { selectPreferredHour } = await import(resolve("server/utils/predictive-send-time.ts"));

  // Below threshold -> fallback, hasData false.
  const low = selectPreferredHour([{ hour: 9, count: 1 }], 3, 18);
  if (low.hasData !== false || low.hour !== 18) {
    fail(`below-threshold selection must return fallback hour 18 (got ${JSON.stringify(low)})`);
  } else ok(`below-threshold returns fallback hour`);

  // Above threshold -> modal hour wins.
  const high = selectPreferredHour([{ hour: 9, count: 2 }, { hour: 20, count: 5 }], 3, 18);
  if (high.hasData !== true || high.hour !== 20) {
    fail(`modal hour 20 must win above threshold (got ${JSON.stringify(high)})`);
  } else ok(`above-threshold returns modal engagement hour`);

  // 7. Runtime: same contact under two timezones must NOT serve a cross-tz cached
  // hour. We resolve a hasData contact in tz A, then tz B, then tz A again; the
  // two zones must yield different local hours and tz A must keep its own value.
  const { getPredictedLocalHoursForContacts, _clearPredictiveCache } = await import(
    resolve("server/utils/predictive-send-time.ts")
  );
  _clearPredictiveCache();
  const tzA = "America/New_York";
  const tzB = "Asia/Tokyo";
  // Probe a handful of low ids to find one with genuine engagement signal.
  const probeIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const aMap = await getPredictedLocalHoursForContacts(probeIds, tzA, 0);
  const signalId = probeIds.find((id) => aMap.get(id)?.hasData === true);
  if (signalId === undefined) {
    ok(`tz cache test skipped (no hasData contact among probe ids; pure-logic + static guards still cover it)`);
  } else {
    const aHour = aMap.get(signalId)!.hour;
    const bHour = (await getPredictedLocalHoursForContacts([signalId], tzB, 0)).get(signalId)!.hour;
    const aHour2 = (await getPredictedLocalHoursForContacts([signalId], tzA, 0)).get(signalId)!.hour;
    if (bHour === aHour) {
      fail(`tz-dependent prediction must differ between ${tzA} and ${tzB} for contact ${signalId} (both ${aHour})`);
    } else ok(`prediction differs by timezone (NY ${aHour} vs Tokyo ${bHour})`);
    if (aHour2 !== aHour) {
      fail(`re-resolving ${tzA} after ${tzB} must return its own cached hour ${aHour}, got ${aHour2} (cross-tz poisoning)`);
    } else ok(`tz A retains its own cached value after tz B (no cache poisoning)`);
  }
  _clearPredictiveCache();

  if (failures > 0) {
    console.error(`\n[test-predictive-send-time] FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log(`\n[test-predictive-send-time] PASSED`);
})();
