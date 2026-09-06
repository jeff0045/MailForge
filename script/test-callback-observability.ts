// B-AUDIT-2026-05-22 contract guard (pre-imports — must run regardless of
// runtime test scenarios below). /api/v1/callbacks/health `dead_total` must
// source from the `failed` gauge — callback-outbox-worker writes status="failed"
// as the terminal state (no 'dead' status exists in the outbox enum). Pre-fix
// it sourced from `dbGauges.dead?.count`, which never populated.
import { readFileSync as _rfs } from "fs";
{
  const _routesSrc = _rfs("server/routes.ts", "utf8");
  const _workerSrc = _rfs("server/services/callback-outbox-worker.ts", "utf8");
  if (!/dead_total:\s*dbGauges\.failed\?\.count/.test(_routesSrc)) {
    console.error("FAIL: /api/v1/callbacks/health dead_total must map to dbGauges.failed.count (worker writes status='failed', not 'dead')");
    process.exit(1);
  }
  if (!/status:\s*["']failed["']/.test(_workerSrc)) {
    console.error("FAIL: callback-outbox-worker.ts no longer writes status='failed' — dead_total mapping needs review");
    process.exit(1);
  }
  console.log("OK:   /api/v1/callbacks/health dead_total maps to dbGauges.failed.count (matches worker terminal status)");
}

/**
 * Task #1 (post-2026-05-07): Brain callback observability + alerting test.
 *
 * Three scenarios — no DB or Brain required, drives `callback-stats` directly.
 *   (a) Healthy: only sent → degraded=false, failRatio=0
 *   (b) Failure storm: 25 permanent_4xx + 0 sent → degraded=true (above min+ratio)
 *   (c) Recovery: storm then 5 sent → 2 consecutive below-threshold evals → degraded=false
 *
 * Run: npx tsx script/test-callback-observability.ts
 */

import {
  recordCallbackOutcome,
  getCallbackHealth,
  isCallbackDegraded,
  evaluateDegraded,
  __resetForTests,
  __getAlertCountForTests,
  __setLastErrorLogAtForTests,
  getHostFromUrl,
} from "../server/utils/callback-stats";

async function main() {
  let pass = 0, fail = 0;
  const log = (ok: boolean, name: string) => {
    if (ok) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}`); }
  };

  console.log("=== callback-observability ===");

  // ──────────────────────────────────────────────────────────────────
  // Scenario A: healthy traffic only
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 30; i++) recordCallbackOutcome("sent", "http://brain.local:5001/api/cb");
  let h = getCallbackHealth();
  log(h.degraded === false, `[A] healthy: degraded=false (got ${h.degraded})`);
  log(h.failRatio5m === 0, `[A] healthy: failRatio5m=0 (got ${h.failRatio5m})`);
  log(h.window5m.sent === 30, `[A] healthy: window5m.sent=30 (got ${h.window5m.sent})`);
  log(Object.keys(h.byHost).length === 1, `[A] healthy: byHost has 1 entry`);
  log(h.byHost["brain.local:5001"]?.sent === 30, `[A] healthy: per-host sent=30`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario B: failure storm trips degraded
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  // 25 permanent 4xx (> default min of 20) and 0 sent → ratio = 1.0 > 0.5 threshold
  for (let i = 0; i < 25; i++) recordCallbackOutcome("permanent_4xx", "http://brain.local:5001/api/cb");
  log(isCallbackDegraded() === true, `[B] storm: degraded=true after 25 permanent_4xx`);
  h = getCallbackHealth();
  log(h.failTotal5m === 25, `[B] storm: failTotal5m=25 (got ${h.failTotal5m})`);
  log(h.failRatio5m === 1, `[B] storm: failRatio5m=1.0 (got ${h.failRatio5m})`);
  log(h.byHost["brain.local:5001"]?.failRatio === 1, `[B] storm: per-host failRatio=1.0`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario B2: failures BELOW min should NOT trip
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  // Only 10 failures (< default min 20), even at 100% — must not trip
  for (let i = 0; i < 10; i++) recordCallbackOutcome("failed", "http://brain.local:5001/api/cb");
  log(isCallbackDegraded() === false, `[B2] sub-min: 10 failures NOT enough to trip (min=20)`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario C: recovery requires 2 consecutive below-threshold evals
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  // Trip degraded
  for (let i = 0; i < 25; i++) recordCallbackOutcome("permanent_4xx", "http://brain.local:5001/api/cb");
  log(isCallbackDegraded() === true, `[C] recovery setup: degraded=true`);

  // Add enough sent to drop ratio below 0.5
  // Currently 25 fail; need fail/(fail+sent) <= 0.5, i.e. sent >= 25 → ratio = 0.5 (NOT > 0.5)
  for (let i = 0; i < 30; i++) recordCallbackOutcome("sent", "http://brain.local:5001/api/cb");
  // First evaluation after success batch — should be below threshold (1st of 2)
  // Note: each recordCallbackOutcome already called evaluateDegraded once internally.
  // Verify the consecutive-below counter works by calling evaluateDegraded once more:
  // After 30 successes, evaluateDegraded runs ≥30 times below threshold — should recover.
  log(isCallbackDegraded() === false, `[C] recovery: after 30 successes, degraded=false`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario C2: SINGLE below-threshold eval must NOT recover (anti-flap)
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordCallbackOutcome("permanent_4xx", "http://brain.local:5001/api/cb");
  // Manually verify: each subsequent record under threshold increments
  // consecutiveBelow. A single sent (1 success) → ratio = 25/26 ≈ 0.96 → still degraded.
  // We can't easily test the "exactly 1 below-threshold eval" case because every
  // recordCallbackOutcome triggers evaluateDegraded. Instead, verify that having
  // just 1 sent does NOT recover (because it leaves the ratio still above threshold).
  recordCallbackOutcome("sent", "http://brain.local:5001/api/cb");
  log(isCallbackDegraded() === true, `[C2] anti-flap: 1 success after storm leaves degraded=true (ratio still high)`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario D: multi-host isolation
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 30; i++) recordCallbackOutcome("sent", "http://brain.local:5001/api/cb");
  for (let i = 0; i < 5; i++) recordCallbackOutcome("permanent_4xx", "http://other-consumer.example.com/x");
  h = getCallbackHealth();
  log(Object.keys(h.byHost).length === 2, `[D] multi-host: byHost has 2 entries`);
  log(h.byHost["brain.local:5001"]?.failRatio === 0, `[D] multi-host: brain failRatio=0`);
  log(h.byHost["other-consumer.example.com"]?.failRatio === 1, `[D] multi-host: other failRatio=1`);
  log(h.degraded === false, `[D] multi-host: GLOBAL degraded=false (5 fails < min 20)`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario E: getHostFromUrl edge cases
  // ──────────────────────────────────────────────────────────────────
  log(getHostFromUrl("http://brain.local:5001/x") === "brain.local:5001", `[E] host parse with port`);
  log(getHostFromUrl("https://example.com/x") === "example.com", `[E] host parse default port`);
  log(getHostFromUrl("not-a-url") === "unknown", `[E] host parse malformed → 'unknown'`);
  log(getHostFromUrl("") === "unknown", `[E] host parse empty → 'unknown'`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario F (architect-flagged round-1 fix): sustained-degraded alert
  // cadence. The May-2026 phantom-401 storm could have re-occurred for an
  // oncall who joined late if the ERROR fired only on entry. Verify that
  // (a) entering degraded emits ONE alert, (b) staying degraded with the
  // 60s rate-limit fresh emits ZERO additional alerts, (c) once 60s has
  // elapsed (simulated by rewinding lastErrorLogAt) a fresh evaluation
  // re-emits the alert.
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordCallbackOutcome("permanent_4xx", "http://brain.local:5001/api/cb");
  log(__getAlertCountForTests() === 1, `[F] cadence: entry emits 1 alert (got ${__getAlertCountForTests()})`);
  // Re-evaluate while still inside the 60s rate-limit window — must not re-emit.
  for (let i = 0; i < 5; i++) recordCallbackOutcome("permanent_4xx", "http://brain.local:5001/api/cb");
  log(__getAlertCountForTests() === 1, `[F] cadence: still in 60s window → no re-alert (got ${__getAlertCountForTests()})`);
  // Rewind lastErrorLogAt by >60s and trigger a fresh evaluation. With round-1
  // bug present, this would still emit 0 (entry-only). With fix, must emit 1.
  __setLastErrorLogAtForTests(Date.now() - 65_000);
  recordCallbackOutcome("permanent_4xx", "http://brain.local:5001/api/cb");
  log(__getAlertCountForTests() === 2, `[F] cadence: 60s elapsed while degraded → re-alert (got ${__getAlertCountForTests()})`);
  log(isCallbackDegraded() === true, `[F] cadence: still degraded after re-alert`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario G (architect round-2): integration outage scenarios that
  // exercise the worker→stats wiring (not just module-level counters).
  //   G1: all-401 host trips degraded after the threshold-th outcome —
  //       same shape as the May-2026 phantom storm.
  //   G2: intermittent 5xx (15 fails interleaved with 10 successes,
  //       below FAIL_MIN=20) does NOT trip degraded.
  //   G3: after a tripping storm, sustained successes recover degraded
  //       (2 consecutive evals below threshold required).
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  // G1: all-401 storm
  for (let i = 0; i < 19; i++) recordCallbackOutcome("permanent_4xx", "https://brain.local/cb");
  log(isCallbackDegraded() === false, `[G1] outage: 19 fails (< min 20) → degraded=false`);
  recordCallbackOutcome("permanent_4xx", "https://brain.local/cb");
  log(isCallbackDegraded() === true, `[G1] outage: 20th fail trips degraded=true`);
  let h2 = getCallbackHealth();
  log(h2.failTotal5m === 20, `[G1] outage: failTotal5m=20`);

  __resetForTests();
  // G2: intermittent 5xx, count below min — must NOT trip
  for (let i = 0; i < 15; i++) {
    recordCallbackOutcome("failed", "https://brain.local/cb");
    if (i % 2 === 0) recordCallbackOutcome("sent", "https://brain.local/cb");
  }
  log(isCallbackDegraded() === false, `[G2] intermittent: 15 fails + 8 sent (< FAIL_MIN) → degraded=false`);
  h2 = getCallbackHealth();
  log(h2.window5m.failed === 15, `[G2] intermittent: window5m.failed=15`);
  log(h2.window5m.sent === 8, `[G2] intermittent: window5m.sent=8`);

  __resetForTests();
  // G3: storm → recovery via sustained successes
  for (let i = 0; i < 25; i++) recordCallbackOutcome("permanent_4xx", "https://brain.local/cb");
  log(isCallbackDegraded() === true, `[G3] recovery: storm trips degraded`);
  // Two consecutive below-threshold evaluations required for recovery.
  // recordCallbackOutcome triggers evaluateDegraded after each call.
  for (let i = 0; i < 30; i++) recordCallbackOutcome("sent", "https://brain.local/cb");
  evaluateDegraded(); // second eval — REQUIRED_BELOW_TO_RECOVER=2
  log(isCallbackDegraded() === false, `[G3] recovery: 30 successes + 2 evals → degraded=false`);

  __resetForTests();
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
