/**
 * Regression: event-inbox drain is atomic / idempotent (audit W3, 2026-06-22).
 *
 * The inbox→events drain is idempotent NOT via per-row ON CONFLICT but via its
 * transactional design: a single BEGIN/COMMIT claims pending rows with
 * FOR UPDATE SKIP LOCKED, inserts them into `events`, and marks them
 * status='processed' — all in the SAME transaction. That guarantees:
 *   - concurrent processors never claim the same row (SKIP LOCKED), and
 *   - a crash before COMMIT rolls back BOTH the event insert AND the
 *     mark-processed, so the row stays 'pending' and is reprocessed cleanly with
 *     no duplicate event.
 *
 * This guard locks that structure so a future refactor can't split the claim /
 * insert / mark across separate transactions (which WOULD allow duplicates or
 * lost events). Adding a unique constraint to the hot `events` table was
 * deliberately avoided as higher-risk than preserving this atomic boundary.
 *
 * Locks the invariants:
 *   [A] processBatch opens BEGIN and the claim uses FOR UPDATE SKIP LOCKED.
 *   [B] the claim, the INSERT INTO events, and the mark-processed UPDATE all live
 *       inside the same processBatch transaction (claim before insert before mark,
 *       single COMMIT, with ROLLBACK on error).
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
const src = readFileSync(join(process.cwd(), "server/services/event-inbox-processor.ts"), "utf8");

const start = src.indexOf("async function processBatch");
const region = src.slice(start, src.indexOf("\nasync function", start + 10) >= 0 ? src.indexOf("\nasync function", start + 10) : src.length);
assert(start > -1, "found processBatch()");

console.log("[A] transactional claim with SKIP LOCKED");
assert(/client\.query\(\s*["'`]BEGIN["'`]\s*\)/.test(region), "processBatch opens a BEGIN transaction");
assert(/FOR UPDATE SKIP LOCKED/.test(region), "claim uses FOR UPDATE SKIP LOCKED");

console.log("[B] claim -> insert -> mark-processed within one transaction");
const beginIdx = region.indexOf('"BEGIN"') >= 0 ? region.indexOf('"BEGIN"') : region.indexOf("'BEGIN'");
const claimIdx = region.indexOf("FROM event_inbox");
const insertIdx = region.indexOf("INSERT INTO events");
const markIdx = region.indexOf("status='processed'");
const commitIdx = Math.max(region.lastIndexOf('"COMMIT"'), region.lastIndexOf("'COMMIT'"));
assert(claimIdx > -1 && insertIdx > -1 && markIdx > -1, "claim, insert-into-events, mark-processed all present");
assert(beginIdx < claimIdx && claimIdx < insertIdx && insertIdx < markIdx, "ordered claim -> insert -> mark");
assert(commitIdx > markIdx, "COMMIT comes after the mark-processed update (single transaction)");
assert(/ROLLBACK/.test(region), "errors ROLLBACK the whole batch (no partial commit)");

if (failed > 0) {
  console.error(`\nEVENT-INBOX-IDEMPOTENT GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nevent-inbox-idempotent: all assertions passed");
