/**
 * Regression: send loop batches suppression + dedup (audit W2, 2026-06-22).
 *
 * auto-sender.processCampaign queued contacts with TWO per-contact DB calls in a
 * loop that runs across the whole audience: getSuppression(email) and
 * wasContactQueuedToday(campaign, contact). On a 100k+ contact campaign that is
 * 200k sequential round-trips. The fix loads both as batch sets up front
 * (getSuppressedEmails + getContactIdsQueuedToday) and does O(1) membership checks.
 *
 * Locks the invariants:
 *   [A] the queueing loop does NOT call getSuppression() or wasContactQueuedToday()
 *       per contact.
 *   [B] it loads getSuppressedEmails(...) + getContactIdsQueuedToday(...) once and
 *       checks membership (suppression compared lowercased).
 *   [C] the batch loads happen before the contact loop (not inside it).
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
const src = readFileSync(join(process.cwd(), "server/services/auto-sender.ts"), "utf8");

// Scope to the queueing routine where the old N+1 lived.
const regionStart = src.indexOf("const eligibleContacts");
const regionEnd = src.indexOf("const pendingItems", regionStart);
assert(regionStart > -1 && regionEnd > regionStart, "queueing routine source anchors found");
const region = regionStart > -1 && regionEnd > regionStart
  ? src.slice(regionStart, regionEnd)
  : "";

console.log("[A] no per-contact suppression / dedup calls in the queue loop");
assert(!/getSuppression\(/.test(region), "no per-contact getSuppression() in queue loop");
assert(!/wasContactQueuedToday\(/.test(region), "no per-contact wasContactQueuedToday() in queue loop");

console.log("[B] batch sets + membership checks");
assert(
  /getSuppressedEmails\(/.test(region),
  "loads suppression set via getSuppressedEmails()",
);
assert(
  /getContactIdsQueuedToday\(\s*campaign\.id\s*\)/.test(region),
  "loads already-queued set via getContactIdsQueuedToday(campaign.id)",
);
assert(
  /suppressedEmails\.has\([\s\S]{0,40}toLowerCase\(\)\s*\)/.test(region),
  "suppression membership checked case-insensitively (lowercased)",
);
assert(
  /alreadyQueuedIds\.has\(\s*contact\.id\s*\)/.test(region),
  "dedup via already-queued set membership",
);

console.log("[C] batch loads precede the contact loop");
const supIdx = region.indexOf("getSuppressedEmails(");
const loopIdx = region.indexOf("for (const contact of eligibleContacts)");
assert(supIdx > -1 && loopIdx > -1 && supIdx < loopIdx, "batch loads happen before the contact loop");

if (failed > 0) {
  console.error(`\nSEND-LOOP BATCH-SUPPRESSION GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nsend-loop-batch-suppression: all assertions passed");
