/**
 * B-AUDIT-2026-05-22 (round 3) regression: per-brand one-click unsubscribe
 * is atomic.
 *
 * Pre-fix the POST /api/unsubscribe/:contactId/:brandId? path issued two
 * separate awaits — setContactBrandSubscription + createSuppression. A crash
 * between left the contact in an inconsistent half-unsubscribed state across
 * the two backing stores. This test locks:
 *
 *   [A] IStorage exposes unsubscribeContactFromBrand
 *   [B] DatabaseStorage wraps both writes in db.transaction(...)
 *   [C] DatabaseStorage uses .onConflictDoNothing({target: suppression.email})
 *       (NOT a JS try/catch on 23505 — Postgres aborts the tx on first error)
 *   [D] routes.ts /api/unsubscribe handler calls unsubscribeContactFromBrand
 *       and NO LONGER issues the 2-write pair inside the brandId branch
 *
 * Run: npx tsx script/test-unsubscribe-brand-atomic.ts
 */
import { readFileSync } from "fs";

const storageSrc = readFileSync("server/storage.ts", "utf8");
const routesSrc = readFileSync("server/routes.ts", "utf8");

function assert(cond: boolean, msg: string) {
  if (!cond) { console.error("FAIL: " + msg); process.exit(1); }
  console.log("OK:   " + msg);
}

console.log("[test-unsubscribe-brand-atomic]");

// [A]
assert(
  /unsubscribeContactFromBrand\(opts:\s*\{\s*contactId:\s*number;\s*brandId:\s*number;\s*email:\s*string;\s*source\?:\s*string\s*\}\)/.test(storageSrc),
  "IStorage exposes unsubscribeContactFromBrand({contactId, brandId, email, source?})",
);

// [B]
assert(
  /async\s+unsubscribeContactFromBrand[\s\S]{0,300}db\.transaction\(/.test(storageSrc),
  "storage.unsubscribeContactFromBrand wraps writes in db.transaction(...)",
);

// [C]
assert(
  /async\s+unsubscribeContactFromBrand[\s\S]{0,2000}onConflictDoNothing\(\s*\{\s*target:\s*suppression\.email/.test(storageSrc),
  "storage.unsubscribeContactFromBrand uses .onConflictDoNothing({target: suppression.email}) on the suppression insert",
);
assert(
  !/async\s+unsubscribeContactFromBrand[\s\S]{0,2000}catch\s*\([^)]*\)[\s\S]{0,200}23505/.test(storageSrc),
  "storage.unsubscribeContactFromBrand does NOT JS-catch 23505 (would leave the Postgres tx aborted)",
);

// [D]
assert(
  /storage\.unsubscribeContactFromBrand\(\{[\s\S]{0,200}contactId,[\s\S]{0,200}brandId,/.test(routesSrc),
  "routes.ts calls storage.unsubscribeContactFromBrand from the /api/unsubscribe handler",
);
// The legacy 2-write pair MUST NOT survive inside the brandId branch
// (we still allow setContactBrandSubscription elsewhere, e.g. resubscribe).
const brandIfBranch = routesSrc.match(/if\s*\(brandId\)\s*\{[\s\S]{0,1200}?\}\s*else\s*\{[\s\S]{0,800}?\}/);
assert(
  brandIfBranch !== null,
  "located the brandId conditional in the unsubscribe handler",
);
if (brandIfBranch) {
  assert(
    !/setContactBrandSubscription\([\s\S]{0,300}createSuppression\(/.test(brandIfBranch[0]),
    "routes.ts no longer issues setContactBrandSubscription + createSuppression as separate awaits inside the brandId branch",
  );
}

console.log("\n[test-unsubscribe-brand-atomic] PASS");
