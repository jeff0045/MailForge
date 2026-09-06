/**
 * Regression: global (no-brand) unsubscribe is atomic + writes suppression (audit W4, 2026-06-22).
 *
 * The per-brand unsubscribe path uses unsubscribeContactFromBrand (one tx,
 * subscription + suppression). The no-brand "global" path previously only flipped
 * contacts.status='unsubscribed' with NO suppression row — so any send path that
 * checks the suppression list (not contact.status) would keep mailing the contact,
 * and a crash could leave status flipped without an opt-out record.
 *
 * Locks the invariants:
 *   [A] storage.unsubscribeContactGlobally wraps BOTH writes in db.transaction:
 *       updates contacts.status='unsubscribed' AND inserts a GLOBAL suppression
 *       (isGlobal: true) with onConflictDoNothing.
 *   [B] the /api/unsubscribe route's no-brand branch calls
 *       storage.unsubscribeContactGlobally — it must NOT fall back to a bare
 *       updateContact(status) (the pre-fix non-atomic, no-suppression path).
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
const routes = readFileSync(join(process.cwd(), "server/routes.ts"), "utf8");

console.log("[A] unsubscribeContactGlobally: atomic status flip + global suppression");
const fnStart = storage.indexOf("async unsubscribeContactGlobally");
assert(fnStart > -1, "storage.unsubscribeContactGlobally exists");
const fn = storage.slice(fnStart, storage.indexOf("async setContactBrandSubscription", fnStart));
assert(/db\.transaction\(/.test(fn), "both writes wrapped in db.transaction");
assert(/update\(contacts\)[\s\S]{0,120}status:\s*["']unsubscribed["']/.test(fn), "flips contacts.status='unsubscribed'");
assert(/insert\(suppression\)/.test(fn), "inserts a suppression row");
assert(/isGlobal:\s*true/.test(fn), "suppression is GLOBAL (isGlobal: true)");
assert(/onConflictDoNothing\(/.test(fn), "suppression insert is conflict-safe");
// update must be inside the transaction callback, not a sibling await.
const txIdx = fn.indexOf("db.transaction(");
const updIdx = fn.indexOf("update(contacts)");
assert(txIdx > -1 && updIdx > txIdx, "status update is INSIDE the transaction");

console.log("[B] route no-brand branch uses the atomic helper");
const routeStart = routes.indexOf('app.post("/api/unsubscribe/:contactId/:brandId?"');
const routeRegion = routes.slice(routeStart, routes.indexOf("app.get(\"/unsubscribe/", routeStart));
assert(routeStart > -1, "found /api/unsubscribe route");
assert(/storage\.unsubscribeContactGlobally\(/.test(routeRegion), "no-brand branch calls storage.unsubscribeContactGlobally");
// Guard against regressing to the bare non-atomic updateContact(status) path.
assert(
  !/updateContact\(\s*contactId\s*,\s*\{\s*status:\s*["']unsubscribed["']\s*\}\s*\)/.test(routeRegion),
  "route does NOT use the bare updateContact(status:'unsubscribed') no-suppression path",
);

if (failed > 0) {
  console.error(`\nGLOBAL-UNSUB-ATOMIC GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nglobal-unsub-atomic: all assertions passed");
