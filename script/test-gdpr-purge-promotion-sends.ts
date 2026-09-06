/**
 * Regression: GDPR purge also erases promotion_sends (audit W4, 2026-06-22).
 *
 * promotion_sends stores the FULL rendered email (subject/html_body/text_body) +
 * recipient_email + contact_id — i.e. PII and message content. An Article 17
 * erasure (purgeContactData) that deleted events/queue/subscriptions/contact but
 * LEFT promotion_sends behind would be legally incomplete.
 *
 * Locks the invariants:
 *   [A] purgeContactData deletes from promotionSends inside its transaction.
 *   [B] deletion matches BOTH contact_id AND recipient_email (rows written before
 *       contact_id was stamped are keyed only by email).
 *   [C] the promotionSends delete uses the transaction handle (tx.delete), not a
 *       post-commit db.delete — so it shares the FOR UPDATE lock + atomicity.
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

const start = storage.indexOf("async purgeContactData");
assert(start > -1, "found purgeContactData()");
const fn = storage.slice(start, storage.indexOf("\nexport const storage", start) >= 0 ? storage.indexOf("\nexport const storage", start) : storage.length);

// Isolate the transaction body so we can assert tx.delete (not a post-commit delete).
const txStart = fn.indexOf("db.transaction(");
const txEnd = fn.indexOf("return result;");
const txBody = fn.slice(txStart, txEnd > txStart ? txEnd : fn.length);

console.log("[A]+[C] promotion_sends purged inside the purge transaction");
assert(/tx\.delete\(promotionSends\)/.test(txBody), "tx.delete(promotionSends) runs inside the transaction");

console.log("[B] purge matches contact_id AND recipient_email");
assert(/eq\(promotionSends\.contactId,\s*contactId\)/.test(txBody), "deletes by promotionSends.contactId");
assert(/eq\(promotionSends\.recipientEmail,/.test(txBody), "also deletes by promotionSends.recipientEmail");

if (failed > 0) {
  console.error(`\nGDPR-PURGE-PROMOTION-SENDS GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\ngdpr-purge-promotion-sends: all assertions passed");
