/**
 * Regression: queue claim + stale-reap use FOR UPDATE SKIP LOCKED (audit W6, 2026-06-22).
 *
 * The send-queue claim path (claimQueueItems) and the stale-lease reaper
 * (resetStaleProcessingItems) both run concurrently across workers. Without
 * `FOR UPDATE SKIP LOCKED` on the inner row-selecting subquery, two workers can
 * lock-wait on the same rows (throughput collapse) or — worse, if the lock clause
 * is dropped — claim the SAME rows and double-send. This guard locks the clause in
 * both hot-path claim queries.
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
const src = readFileSync(join(process.cwd(), "server/storage.ts"), "utf8");

function bodyOf(method: string): string {
  const idx = src.indexOf(`async ${method}(`);
  if (idx === -1) return "";
  // Bound the scan to the next ~3k chars — enough to cover the SQL template.
  return src.slice(idx, idx + 3000);
}

console.log("[A] claimQueueItems uses FOR UPDATE SKIP LOCKED");
const claimBody = bodyOf("claimQueueItems");
assert(claimBody.length > 0, "found claimQueueItems");
assert(/FOR UPDATE SKIP LOCKED/.test(claimBody), "claimQueueItems inner select uses FOR UPDATE SKIP LOCKED");

console.log("[B] resetStaleProcessingItems uses FOR UPDATE SKIP LOCKED");
const reapBody = bodyOf("resetStaleProcessingItems");
assert(reapBody.length > 0, "found resetStaleProcessingItems");
assert(/FOR UPDATE SKIP LOCKED/.test(reapBody), "resetStaleProcessingItems inner select uses FOR UPDATE SKIP LOCKED");

if (failed > 0) {
  console.error(`\nDISPATCH-CLAIM-SKIP-LOCKED GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\ndispatch-claim-skip-locked: all assertions passed");
