/**
 * B-AUDIT-2026-05-22 regression: storage.suppressContact wraps the
 * createSuppression + updateContact pair in a single transaction.
 *
 * Pre-fix, two confirmed sites (email-sender.ts:309 and routes.ts:7167)
 * issued these as two separate awaits. A crash between them left the
 * contact "active" while globally suppressed — so the next campaign would
 * try to send to a known-bad address, generating a fresh bounce and
 * inflating the failure_rate denominator (T003 SLO would mask this).
 *
 * This is a static-grep regression. It locks:
 *   [A] storage exposes suppressContact in both IStorage interface
 *       and the DatabaseStorage impl.
 *   [B] the impl wraps writes in db.transaction(...).
 *   [C] email-sender.ts no longer issues the 2-write pair (suppression
 *       insert + contact.update); it routes through suppressContact.
 *   [D] suppressContact tolerates the unique-violation (23505) case so
 *       a duplicate suppression doesn't abort the contact-status flip.
 */
import { readFileSync } from "fs";

let failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) console.log(`  OK:   ${msg}`);
  else { console.log(`  FAIL: ${msg}`); failed++; }
}

console.log("[test-suppress-contact-atomic]");

const storageSrc = readFileSync("server/storage.ts", "utf8");
const emailSenderSrc = readFileSync("server/services/email-sender.ts", "utf8");

// [A] interface + impl
assert(
  /suppressContact\(opts:\s*\{/.test(storageSrc),
  "storage.ts: IStorage exposes suppressContact(...)",
);
assert(
  /async\s+suppressContact\(/.test(storageSrc),
  "storage.ts: DatabaseStorage implements suppressContact",
);

// [B] transactional
assert(
  /async\s+suppressContact[\s\S]{0,800}db\.transaction\(/.test(storageSrc),
  "storage.suppressContact wraps writes in db.transaction(...)",
);

// [C] SQL-level conflict handling (NOT a JS try/catch — that would leave
//     the Postgres tx aborted and the contact update would fail).
assert(
  /async\s+suppressContact[\s\S]{0,1500}onConflictDoNothing\(\s*\{\s*target:\s*suppression\.email/.test(storageSrc),
  "storage.suppressContact uses .onConflictDoNothing({target: suppression.email}) so duplicate suppression doesn't abort the tx",
);
assert(
  !/async\s+suppressContact[\s\S]{0,1500}catch\s*\([^)]*\)[\s\S]{0,200}23505/.test(storageSrc),
  "storage.suppressContact does NOT use a JS try/catch on 23505 (that pattern leaves the Postgres tx aborted)",
);

// [D] email-sender no longer issues the 2-write pair (bounce path)
//     Specifically, no `createSuppression({...reason:"bounce"...})` followed
//     by `updateContact(..., { status: "bounced" })` outside the same
//     suppressContact call.
const hasOldBouncePair =
  /storage\.createSuppression\(\{[^}]*reason:\s*"bounce"[\s\S]{0,400}storage\.updateContact\([^)]*status:\s*"bounced"/.test(
    emailSenderSrc,
  );
assert(
  !hasOldBouncePair,
  "email-sender.ts no longer issues separate createSuppression + updateContact pair on bounce",
);
assert(
  /storage\.suppressContact\(\s*\{[^}]*reason:\s*"bounce"/.test(emailSenderSrc),
  "email-sender.ts routes bounce path through storage.suppressContact",
);

if (failed > 0) {
  console.log(`\n[test-suppress-contact-atomic] FAIL: ${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\n[test-suppress-contact-atomic] PASS");
