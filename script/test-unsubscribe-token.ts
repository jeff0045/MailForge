/**
 * Regression test for server/utils/unsubscribe-token.ts
 *
 * Audit Wave-8 (2026-05-07): tokens were truncated to 16 hex chars (64 bits
 * of HMAC entropy) — well below the 128-bit RFC 2104 §5 floor. The fix
 * generates full 64-char (256-bit) tokens going forward, while continuing to
 * accept legacy 16-char tokens so emails already in inboxes still unsubscribe
 * correctly.
 *
 * Run: npx tsx script/test-unsubscribe-token.ts
 */
import crypto from "crypto";

// Must set BEFORE importing the module — the module captures the secret at load.
process.env.UNSUBSCRIBE_SECRET = "test-secret-fixed-for-regression";

const {
  generateUnsubscribeToken,
  verifyUnsubscribeToken,
  getUnsubscribeTokenStats,
  __resetUnsubscribeTokenStatsForTests,
} = await import("../server/utils/unsubscribe-token");

const FAILURES: string[] = [];
function expect(name: string, cond: boolean, detail?: string) {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    FAILURES.push(name + (detail ? ` — ${detail}` : ""));
    console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`);
  }
}

function legacyToken(contactId: number, brandId?: number | null): string {
  const data = brandId ? `${contactId}:${brandId}` : `${contactId}`;
  return crypto
    .createHmac("sha256", process.env.UNSUBSCRIBE_SECRET!)
    .update(data)
    .digest("hex")
    .slice(0, 16);
}

console.log("\n=== unsubscribe-token regression suite ===\n");
__resetUnsubscribeTokenStatsForTests();

// 1. New tokens are full 64 hex chars
const t1 = generateUnsubscribeToken(42, 7);
expect("generateUnsubscribeToken returns 64 hex chars", t1.length === 64, `got len=${t1.length}`);
expect("generateUnsubscribeToken returns lowercase hex", /^[0-9a-f]{64}$/.test(t1));

// 2. Verify accepts the full token it generated
expect("verify accepts new full token", verifyUnsubscribeToken(t1, 42, 7));

// 3. Verify accepts legacy 16-char token (backward compat)
const legacy = legacyToken(42, 7);
expect("verify accepts legacy 16-char token", verifyUnsubscribeToken(legacy, 42, 7));

// 4. Wrong contact rejected (full)
expect("verify rejects mismatched contactId (full)", !verifyUnsubscribeToken(t1, 99, 7));
expect("verify rejects mismatched contactId (legacy)", !verifyUnsubscribeToken(legacy, 99, 7));

// 5. Wrong brand rejected
expect("verify rejects mismatched brandId (full)", !verifyUnsubscribeToken(t1, 42, 9));
expect("verify rejects mismatched brandId (legacy)", !verifyUnsubscribeToken(legacy, 42, 9));

// 6. brandId=null vs brandId=7 are different
const tNull = generateUnsubscribeToken(42, null);
expect("brandId=null token differs from brandId=7", tNull !== t1);
expect("verify accepts brandId=null token", verifyUnsubscribeToken(tNull, 42, null));
expect("verify rejects brandId=null token used with brand", !verifyUnsubscribeToken(tNull, 42, 7));

// 7. Malformed input does NOT throw — must return false safely
let threw = false;
try {
  expect("verify rejects empty string", !verifyUnsubscribeToken("", 42, 7));
  expect("verify rejects non-hex chars", !verifyUnsubscribeToken("zzzzzzzzzzzzzzzz", 42, 7));
  expect("verify rejects wrong length (8 chars)", !verifyUnsubscribeToken("deadbeef", 42, 7));
  expect("verify rejects wrong length (32 chars)", !verifyUnsubscribeToken("a".repeat(32), 42, 7));
  expect("verify rejects wrong length (65 chars)", !verifyUnsubscribeToken("a".repeat(65), 42, 7));
  // @ts-expect-error — intentionally passing wrong type to confirm safety
  expect("verify rejects non-string", !verifyUnsubscribeToken(undefined, 42, 7));
  // @ts-expect-error
  expect("verify rejects null", !verifyUnsubscribeToken(null, 42, 7));
} catch (e) {
  threw = true;
  console.log("  ✗ unexpected throw:", (e as Error).message);
}
expect("verify never throws on malformed input", !threw);

// 8. Case insensitivity / whitespace tolerance (defensive)
expect("verify accepts uppercase token", verifyUnsubscribeToken(t1.toUpperCase(), 42, 7));
expect("verify accepts surrounding whitespace", verifyUnsubscribeToken(`  ${t1}  `, 42, 7));

// 9. Stats are populated
const s = getUnsubscribeTokenStats();
expect("stats.fullTokenAccepted > 0", s.fullTokenAccepted > 0, JSON.stringify(s));
expect("stats.legacyTokenAccepted > 0", s.legacyTokenAccepted > 0, JSON.stringify(s));
expect("stats.rejected > 0", s.rejected > 0, JSON.stringify(s));

// 10. Brute-force resistance — exhaustive guess against 1 contact must miss
let bruteHits = 0;
for (let i = 0; i < 5000; i++) {
  const guess = crypto.randomBytes(32).toString("hex");
  if (verifyUnsubscribeToken(guess, 42, 7)) bruteHits++;
}
expect("5000 random 64-char guesses all rejected", bruteHits === 0, `bruteHits=${bruteHits}`);

console.log("\n=== Summary ===");
if (FAILURES.length === 0) {
  console.log(`✅ All checks passed.`);
  process.exit(0);
} else {
  console.log(`❌ ${FAILURES.length} failure(s):`);
  for (const f of FAILURES) console.log("  - " + f);
  process.exit(1);
}
