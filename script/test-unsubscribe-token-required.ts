/**
 * Regression guard: tokenless-unsubscribe bypass (audit 2026-07-11).
 *
 * Both unsubscribe handlers (POST /api/unsubscribe/:contactId/:brandId? and
 * GET /unsubscribe/:contactId/:brandId?) previously wrapped verification in
 * `if (token) { ... }` — a request with NO token skipped verification entirely
 * and unsubscribed the contact. Anyone iterating contact IDs could
 * mass-unsubscribe the whole list (list-pollution sabotage).
 *
 * Every unsubscribe link this system has ever generated (email-sender.ts and
 * multi-node-processor.ts) embeds a token, so a tokenless request is never a
 * legitimate recipient. The fix requires a token: missing/invalid → same
 * anti-enumeration fake-success response with NO state change. Emergency
 * escape hatch: UNSUBSCRIBE_ALLOW_TOKENLESS=true.
 *
 * Pure source-grep test. Exit 0/1.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-unsubscribe-token-required]");

const src = readFileSync(resolve("server/routes.ts"), "utf8");

// [A] The tokenless guard must exist in BOTH handlers (POST JSON + GET HTML).
const guardMatches = src.match(/if \(!token && !allowTokenless\)/g) || [];
if (guardMatches.length >= 2) ok(`tokenless guard present in ${guardMatches.length} handlers (need >= 2)`);
else fail(`tokenless guard "if (!token && !allowTokenless)" found ${guardMatches.length} time(s), need >= 2`);

// [B] The escape hatch must be the explicit literal-"true" env check.
const hatchMatches = src.match(/process\.env\.UNSUBSCRIBE_ALLOW_TOKENLESS === ["']true["']/g) || [];
if (hatchMatches.length >= 2) ok(`UNSUBSCRIBE_ALLOW_TOKENLESS === "true" checked in ${hatchMatches.length} handlers`);
else fail(`UNSUBSCRIBE_ALLOW_TOKENLESS literal-"true" check found ${hatchMatches.length} time(s), need >= 2`);

// [C] Each guard must appear BEFORE the contact is loaded in its handler —
// i.e. between the `const token` assignment and the storage.getContact call.
// Extract both handler bodies and verify ordering.
for (const anchor of ['app.post("/api/unsubscribe/', 'app.get("/unsubscribe/']) {
  const start = src.indexOf(anchor);
  if (start === -1) { fail(`handler anchor not found: ${anchor}`); continue; }
  const body = src.slice(start, start + 4000);
  const guardIdx = body.indexOf("if (!token && !allowTokenless)");
  const contactIdx = body.indexOf("storage.getContact(");
  if (guardIdx !== -1 && contactIdx !== -1 && guardIdx < contactIdx) {
    ok(`${anchor} — tokenless guard runs before contact load`);
  } else {
    fail(`${anchor} — tokenless guard missing or placed after contact load (guard=${guardIdx}, contact=${contactIdx})`);
  }
}

// [D] Token verification itself must still exist (don't let a refactor drop it).
if (/verifyUnsubscribeToken\(token, contactId, brandIdParam\)/.test(src)) ok("verifyUnsubscribeToken still enforced for supplied tokens");
else fail("verifyUnsubscribeToken call missing from unsubscribe handlers");

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
