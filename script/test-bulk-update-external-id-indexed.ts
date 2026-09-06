/**
 * Regression guard: bulk-update externalUserId silent miss (audit 2026-07-11).
 *
 * The /api/v1/contacts/bulk-update externalUserId+brandId path previously did
 * `getContacts({ brandId, limit: 10000 })` then an in-memory `.find()` — per
 * entry. Two bugs in one: (1) O(10k) rows fetched per entry (a 500-entry batch
 * = 5M rows through the wire), and (2) any contact beyond the first 10,000 in
 * the brand was silently reported "notFound" — updates dropped without error.
 * Brands are already past 100k contacts, so this was actively losing updates.
 *
 * The fix is a direct indexed lookup: storage.getContactByExternalIdAndBrand.
 * This guard fails if anyone reverts to the fetch-and-scan pattern.
 *
 * Pure source-grep test. Exit 0/1.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-bulk-update-external-id-indexed]");

const routes = readFileSync(resolve("server/routes.ts"), "utf8");
const storage = readFileSync(resolve("server/storage.ts"), "utf8");

// [A] routes.ts must use the indexed storage method for the externalUserId path.
if (/storage\.getContactByExternalIdAndBrand\(entry\.externalUserId, entry\.brandId\)/.test(routes)) {
  ok("bulk-update uses storage.getContactByExternalIdAndBrand(entry.externalUserId, entry.brandId)");
} else {
  fail("bulk-update no longer uses the indexed getContactByExternalIdAndBrand lookup");
}

// [B] The old fetch-10k-and-scan pattern must be gone.
if (/brandContacts\.find\([^)]*externalUserId/.test(routes)) {
  fail("old in-memory brandContacts.find(...externalUserId...) scan is back in routes.ts");
} else {
  ok("no in-memory externalUserId scan over a bulk contact fetch");
}

// [C] The storage method must exist, filter on BOTH columns, and be bounded.
const mStart = storage.indexOf("async getContactByExternalIdAndBrand(");
if (mStart === -1) {
  fail("storage.getContactByExternalIdAndBrand method missing");
} else {
  const rest = storage.slice(mStart);
  const mEnd = rest.search(/\n  async /);
  const body = mEnd === -1 ? rest.slice(0, 2000) : rest.slice(0, mEnd);
  if (/eq\(contacts\.externalUserId, externalUserId\)/.test(body) && /eq\(contacts\.brandId, brandId\)/.test(body)) {
    ok("storage method filters on externalUserId AND brandId in SQL");
  } else {
    fail("storage method does not filter on both externalUserId and brandId in SQL");
  }
  if (/\.limit\(1\)/.test(body)) ok("storage method is bounded (.limit(1))");
  else fail("storage method missing .limit(1)");
}

// [D] Interface declaration must exist so implementations can't silently drop it.
if (/getContactByExternalIdAndBrand\(externalUserId: string, brandId: number\): Promise<Contact \| undefined>;/.test(storage)) {
  ok("IStorage interface declares getContactByExternalIdAndBrand");
} else {
  fail("IStorage interface declaration for getContactByExternalIdAndBrand missing");
}

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
