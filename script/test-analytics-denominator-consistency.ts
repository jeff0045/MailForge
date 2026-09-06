/**
 * Regression: analytics bot-filter + delivery denominator consistency (audit W4, 2026-06-22).
 *
 * Two analytics surfaces compute the same rates: getDashboardStats (cohort-anchored,
 * send_queue based) and getAnalyticsOverview (events based). They drifted:
 *   - opens were bot-filtered but clicks were NOT, in BOTH functions → clickRate
 *     inflated by link-prefetch / scanner bots.
 *   - getDashboardStats delivery-rate denominator included failed_transport, but
 *     getAnalyticsOverview used delivered/sent → a transport meltdown stayed
 *     invisible at ~100% on the overview.
 *
 * Locks the invariants:
 *   [A] getDashboardStats bot-filters BOTH opened and clicked cohort rates.
 *   [B] getAnalyticsOverview bot-filters BOTH opened and clicked distinct counts.
 *   [C] both delivery-rate denominators include failed_transport attempts (NOT a
 *       bare delivered/sent).
 *
 * Pure unit test: no DB, source-grep only. Exit 0/1.
 */
import { readFileSync } from "fs";
import { join } from "path";

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  FAIL: ${msg}`); failed++; }
  else { console.log(`  ok   ${msg}`); }
}
const storage = readFileSync(join(process.cwd(), "server/storage.ts"), "utf8");

const dashStart = storage.indexOf("const settled = await Promise.allSettled");
const dashEnd = storage.indexOf("const failedBuckets", dashStart);
const dash = storage.slice(dashStart, dashEnd);
const ovStart = storage.indexOf("async getAnalyticsOverview");
const ovEnd = storage.indexOf("async getDomainHealthScores", ovStart);
const ov = storage.slice(ovStart, ovEnd);

console.log("[A] getDashboardStats: opens AND clicks bot-filtered (excludeBots=true)");
assert(/cohortRateSql\("opened",\s*startDate,\s*endDate,\s*true\)/.test(dash), "opened cohort excludes bots");
assert(/cohortRateSql\("clicked",\s*startDate,\s*endDate,\s*true\)/.test(dash), "clicked cohort excludes bots (was false)");
assert(!/cohortRateSql\("clicked",\s*startDate,\s*endDate,\s*false\)/.test(dash), "clicked cohort is NOT excludeBots=false");

console.log("[B] getAnalyticsOverview: opens AND clicks bot-filtered (notBotFilter)");
assert(/distinctQueueCount\("opened",\s*notBotFilter\)/.test(ov), "opened count excludes bots");
assert(/distinctQueueCount\("clicked",\s*notBotFilter\)/.test(ov), "clicked count excludes bots");
assert(!/distinctQueueCount\("clicked"\)\s*,/.test(ov), "clicked count is NOT unfiltered");

console.log("[C] delivery-rate denominator includes failed_transport in BOTH");
// Dashboard: transportAttempts = sent + failedTransport.
assert(/transportAttemptsCurrent\s*=\s*sentCurrent\s*\+\s*failedTransportCurrent/.test(storage), "dashboard denominator = sent + failed_transport");
// Overview: transportAttempts = sent + failedTransport, used in deliveryRate.
assert(/transportAttempts\s*=\s*sent\s*\+\s*failedTransport/.test(ov), "overview denominator = sent + failed_transport");
assert(/delivered\s*\/\s*transportAttempts/.test(ov), "overview deliveryRate divides by transportAttempts (not bare sent)");
assert(/failure_class|failureClass/.test(ov) && /failed_transport/.test(ov), "overview counts only failed_transport failures");

if (failed > 0) {
  console.error(`\nANALYTICS-DENOMINATOR-CONSISTENCY GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nanalytics-denominator-consistency: all assertions passed");
