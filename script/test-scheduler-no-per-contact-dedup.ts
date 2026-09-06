/**
 * Regression: scheduler dedup is set-based, not N+1 (audit W2, 2026-06-22).
 *
 * processTimezoneAwareCampaigns used to call storage.wasContactQueuedToday() once
 * PER contact inside the cohort loop — one DB round-trip per cohort member, which
 * dominated scheduling latency on 100k+ contact campaigns. The fix loads the
 * already-queued-today contact IDs in ONE query (getContactIdsQueuedToday) and
 * checks set membership in memory.
 *
 * Locks the invariants:
 *   [A] campaign-scheduler does NOT call wasContactQueuedToday() (the per-contact
 *       N+1) anywhere.
 *   [B] it loads the batch set via getContactIdsQueuedToday() and dedups via
 *       set membership, marking newly-queued IDs in the same set to prevent
 *       intra-tick re-queue.
 *   [C] the batch load happens OUTSIDE the per-contact inner loop.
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
const src = readFileSync(join(process.cwd(), "server/services/campaign-scheduler.ts"), "utf8");

console.log("[A] no per-contact wasContactQueuedToday N+1");
assert(
  !/\bstorage\.wasContactQueuedToday\s*\(/.test(src),
  "campaign-scheduler does not call storage.wasContactQueuedToday (N+1 removed)",
);

console.log("[B] batch set load + membership dedup");
assert(
  /getContactIdsQueuedToday\(\s*campaign\.id\s*\)/.test(src),
  "loads already-queued IDs via getContactIdsQueuedToday(campaign.id)",
);
assert(
  /alreadyQueuedIds\.has\(\s*contact\.id\s*\)/.test(src),
  "dedups via in-memory set membership",
);
assert(
  /alreadyQueuedIds\.add\(\s*contact\.id\s*\)/.test(src),
  "marks newly-queued IDs in the set (no intra-tick re-queue)",
);

console.log("[C] batch load is outside the per-contact inner loop");
const loadIdx = src.indexOf("getContactIdsQueuedToday(campaign.id)");
const innerLoopIdx = src.indexOf("for (const contact of batch)");
assert(loadIdx > -1 && innerLoopIdx > -1 && loadIdx < innerLoopIdx, "batch load precedes the per-contact loop");

if (failed > 0) {
  console.error(`\nSCHEDULER NO-PER-CONTACT-DEDUP GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nscheduler-no-per-contact-dedup: all assertions passed");
