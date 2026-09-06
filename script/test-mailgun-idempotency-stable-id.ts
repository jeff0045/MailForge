/**
 * Regression guard: Mailgun webhook idempotency uses a retry-stable id (2026-07-05).
 *
 * Bug: the dedup id was `eventData.id || req.body.signature.token`. The Mailgun
 * signature token is per-REQUEST, so a genuine Mailgun retry (same event,
 * missing id) arrived with a fresh token and was NOT recognised as a duplicate
 * → double-processed. (recordWebhookEventOnce already fails-open when the id is
 * missing, so the token fallback added no dedup value and actively broke it.)
 *
 * Fix: prefer eventData.id; when absent derive a retry-stable composite from the
 * event's own fields (event + recipient + eventData.timestamp) — never the
 * per-request signature token.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-mailgun-idempotency-stable-id]");

const src = readFileSync(resolve("server/api/webhooks/mailgun.ts"), "utf8");
const m = src.match(/const\s+mgEventId[\s\S]*?;/);

if (!m) {
  fail("mgEventId assignment not found");
} else {
  const assign = m[0];
  if (/signature/i.test(assign) || /\.token\b/.test(assign)) fail("mgEventId still references the per-request signature token");
  else ok("mgEventId no longer uses the signature token");

  if (!/eventData\.id/.test(assign)) fail("mgEventId no longer prefers the stable eventData.id");
  else ok("mgEventId prefers eventData.id");

  if (!/mg-composite|eventData\.timestamp/.test(assign)) fail("mgEventId fallback is not a retry-stable composite");
  else ok("mgEventId fallback is a retry-stable composite");
}

if (failures > 0) {
  console.error(`\n[test-mailgun-idempotency-stable-id] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log("\n[test-mailgun-idempotency-stable-id] PASS\n");
