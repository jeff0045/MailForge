/**
 * Regression: send-result counters before best-effort events (audit W3, 2026-06-22).
 *
 * After finalizeDelivered() atomically settles send_queue + campaigns,
 * handleSendResult writes: node/domain sent_today counters (SAFETY-CRITICAL —
 * they gate warmup caps) AND sent/delivered observability events. Pre-fix the
 * events were written FIRST, so a createEvent() throw left the row settled but
 * the counters un-incremented → sent_today UNDER-counts → routing believes it has
 * headroom and can BREACH the warmup cap (the dangerous direction).
 *
 * Locks the invariants:
 *   [A] all post-settlement side effects stay gated by `settlement.rowsAffected`
 *       (idempotent — duplicate settlement never double-bumps).
 *   [B] node + domain counter increments happen BEFORE the createEvent() calls.
 *   [C] the createEvent() calls are wrapped in try/catch so a failed event can't
 *       skip the counters or throw out of the settled path.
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
const src = readFileSync(join(process.cwd(), "server/services/email-sender.ts"), "utf8");

// Isolate the success branch of handleSendResult.
const start = src.indexOf("if (settlement.rowsAffected > 0)");
const region = src.slice(start, src.indexOf("} else {", start));
assert(start > -1, "found rowsAffected-gated settlement block");

console.log("[A] side effects gated by idempotent rowsAffected check");
assert(/settlement\.rowsAffected\s*>\s*0/.test(region), "block gated by settlement.rowsAffected > 0");

console.log("[B] counters incremented before events");
const nodeIdx = region.indexOf("storage.incrementNodeSentCounters");
const domainIdx = region.indexOf("storage.incrementDomainSentCounter");
const eventIdx = region.indexOf("storage.createEvent");
assert(nodeIdx > -1 && domainIdx > -1, "node + domain counters still incremented");
assert(eventIdx > -1, "sent/delivered events still written");
assert(nodeIdx < eventIdx && domainIdx < eventIdx, "BOTH counter increments precede the first createEvent");

console.log("[C] events are best-effort (wrapped in try/catch)");
const tryIdx = region.indexOf("try {");
assert(tryIdx > -1 && tryIdx < eventIdx, "a try block opens before the createEvent calls");
assert(/catch\s*\(\s*evErr\s*\)/.test(region), "createEvent calls are wrapped in catch (best-effort)");
// Counter increments must NOT be inside the events try/catch.
assert(nodeIdx < tryIdx && domainIdx < tryIdx, "counter increments are OUTSIDE the events try/catch");

if (failed > 0) {
  console.error(`\nSEND-RESULT-ATOMIC-COUNTERS GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nsend-result-atomic-counters: all assertions passed");
