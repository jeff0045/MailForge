/**
 * Regression (audit 2026-06-13, P4 SLO-denominator bug): the dashboard
 * deliveryRate must count transport FAILURES in its denominator, otherwise a
 * dispatch meltdown is invisible and deliveryRate pins at ~100%.
 *
 * The bug: getDashboardStats computed
 *     deliveryRate = (sentCurrent - bounceCurrent) / sentCurrent
 * where sentCurrent = count(status IN ('sent','delivered')). Rows with
 * status='failed' / failure_class='failed_transport' were excluded entirely, so
 * the rate could never drop below ~(100 - bounce%).
 *
 * The fix introduces transportAttempts = sent + failed_transport and divides by
 * THAT for deliveryRate only. Engagement rates (open/click/bounce/complaint)
 * must stay over sentCurrent — this guard pins both halves so neither the bug
 * returns nor the engagement denominators drift.
 *
 * Pure static test: no DB. Exits 0 on pass, 1 on any failure.
 */
import { readFileSync } from "fs";
import { join } from "path";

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

const src = readFileSync(join(repoRoot, "server/storage.ts"), "utf8");

// Isolate the getDashboardStats function body so assertions don't match
// unrelated code elsewhere in storage.ts.
const startIdx = src.indexOf("async getDashboardStats(");
assert(startIdx !== -1, "found the getDashboardStats function");
const nextFnIdx = src.indexOf("async getDashboardTrends(", startIdx);
const body = startIdx === -1 ? "" : src.slice(startIdx, nextFnIdx === -1 ? startIdx + 12000 : nextFnIdx);

console.log("[A] a failed_transport count is computed over the report window");
assert(
  /failed_transport/.test(body) &&
    /sendQueue\.failureClass/.test(body) &&
    /eq\(\s*sendQueue\.status\s*,\s*["']failed["']\s*\)/.test(body),
  "computes a count of status='failed' AND failure_class='failed_transport'",
);

console.log("[B] deliveryRate denominator includes transport failures");
assert(
  /transportAttemptsCurrent\s*=\s*sentCurrent\s*\+\s*failedTransportCurrent/.test(body),
  "defines transportAttemptsCurrent = sentCurrent + failedTransportCurrent",
);
assert(
  /const\s+deliveryRate\s*=\s*transportAttemptsCurrent\s*>\s*0\s*\?[^;]*deliveredCurrent\s*\/\s*transportAttemptsCurrent/.test(body),
  "deliveryRate divides deliveredCurrent by transportAttemptsCurrent",
);
assert(
  /prevDeliveryRate\s*=\s*transportAttemptsPrevious\s*>\s*0\s*\?[^;]*deliveredPrevious\s*\/\s*transportAttemptsPrevious/.test(body),
  "prevDeliveryRate (trend base) also divides by transportAttemptsPrevious",
);

console.log("[C] the buggy bare sent denominator for deliveryRate is gone");
assert(
  !/const\s+deliveryRate\s*=\s*sentCurrent\s*>\s*0\s*\?[^;]*deliveredCurrent\s*\/\s*sentCurrent/.test(body),
  "deliveryRate is NOT computed as deliveredCurrent / sentCurrent",
);

console.log("[D] engagement rates are unchanged (still over the sent cohort)");
assert(
  /const\s+openRate\s*=\s*sentCurrent\s*>\s*0\s*\?[^;]*openCurrent\s*\/\s*sentCurrent/.test(body),
  "openRate still divides by sentCurrent (not transportAttempts)",
);
assert(
  /const\s+clickRate\s*=\s*sentCurrent\s*>\s*0\s*\?[^;]*clickCurrent\s*\/\s*sentCurrent/.test(body),
  "clickRate still divides by sentCurrent (not transportAttempts)",
);
assert(
  /const\s+bounceRate\s*=\s*sentCurrent\s*>\s*0\s*\?[^;]*bounceCurrent\s*\/\s*sentCurrent/.test(body),
  "bounceRate still divides by sentCurrent (not transportAttempts)",
);

if (failed > 0) {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
console.log("\nPASS: deliveryRate denominator includes failed_transport; engagement rates unchanged.");
