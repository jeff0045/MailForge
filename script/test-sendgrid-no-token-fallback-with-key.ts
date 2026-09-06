/**
 * Regression (audit 2026-06-10): SendGrid webhook signature is authoritative.
 *
 * When SENDGRID_WEBHOOK_PUBLIC_KEY is configured, the ECDSA signature MUST be
 * the sole authority — there is NO token fallback. The previous code honored
 * SENDGRID_ALLOW_TOKEN_FALLBACK even with a public key set, letting anyone
 * holding the shared WEBHOOK_SECRET forge events (list poisoning, fake
 * delivery/open/bounce) by omitting/corrupting the signature. This guards the
 * fix so the bypass cannot silently return.
 *
 * Pure static test: no DB. Exits 0 on pass, 1 on any failure.
 */
import { readFileSync } from "fs";
import { join } from "path";

const repoRoot = process.cwd();
let failed = 0;

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error(`  FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok   ${msg}`);
  }
}

const rawSrc = readFileSync(join(repoRoot, "server/api/webhooks/sendgrid.ts"), "utf8");

// Strip comments so the explanatory note documenting the removed footgun does
// not trip the "flag no longer referenced in CODE" assertions below.
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/([^:])\/\/[^\n]*/g, "$1")
    .replace(/^\s*\/\/[^\n]*/gm, "");
}
const src = stripComments(rawSrc);

console.log("[A] no token-fallback escape hatch inside the public-key branch");
// The whole point: SENDGRID_ALLOW_TOKEN_FALLBACK must no longer weaken
// signature verification. The flag is removed entirely from this handler's code.
assert(
  !/SENDGRID_ALLOW_TOKEN_FALLBACK/.test(src),
  "SENDGRID_ALLOW_TOKEN_FALLBACK no longer referenced in code",
);
assert(
  !/allowTokenFallback/.test(src),
  "allowTokenFallback variable no longer present",
);

console.log("[B] public-key branch hard-rejects on bad signature / stale ts");
const pkIdx = src.indexOf("if (publicKey)");
assert(pkIdx !== -1, "found the `if (publicKey)` branch");
if (pkIdx !== -1) {
  // Bound the public-key branch up to its `else if (!validateWebhookToken`.
  const elseIdx = src.indexOf("else if (!validateWebhookToken", pkIdx);
  const branch = src.slice(pkIdx, elseIdx === -1 ? pkIdx + 2000 : elseIdx);
  assert(
    !/validateWebhookToken/.test(branch),
    "public-key branch never calls validateWebhookToken (no token fallback)",
  );
  assert(
    /timestamp out of window/.test(branch),
    "stale timestamp is hard-rejected (403)",
  );
  assert(
    /invalid SendGrid signature/.test(branch),
    "invalid signature is hard-rejected (403)",
  );
  assert(
    /verifier\.verify\(\s*publicKey/.test(branch),
    "signature is verified against the configured public key",
  );
}

if (failed === 0) {
  console.log("\nPASS: SendGrid signature is authoritative; no token bypass.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
