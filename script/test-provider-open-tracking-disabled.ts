/**
 * Regression guard for H-E1 (2026-05-22).
 *
 * MailForge owns open tracking via its pixel + inbound webhook events.
 * Both Mailgun and SendGrid, when their own open_tracking is enabled,
 * strip our <img> pixel and substitute their own — which under-fires and
 * causes the provider's reported open rate to fall to ~half of the
 * pixel-tracked open rate (see replit.md "Mailgun double open-tracking
 * gotcha"). Click-tracking is intentionally left ON because we do NOT
 * rewrite outbound links on the provider paths; turning provider click
 * tracking off would zero clicks for MG/SG sends.
 *
 * This is a pure source-grep test: if anyone re-enables provider open
 * tracking it fails before the change can deploy.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-provider-open-tracking-disabled]");

// ---- Mailgun -------------------------------------------------------------
const mg = readFileSync(resolve("server/providers/mailgun.ts"), "utf8");
{
  // The "o:tracking-opens" form field MUST be set to "no" exactly once and
  // MUST NOT be "yes" anywhere.
  const yesMatch = mg.match(/o:tracking-opens["']\s*,\s*["']yes["']/);
  if (yesMatch) fail(`Mailgun has o:tracking-opens="yes" (substr=${yesMatch[0]})`);
  else ok(`Mailgun: o:tracking-opens="yes" not present`);

  const noMatch = mg.match(/o:tracking-opens["']\s*,\s*["']no["']/);
  if (!noMatch) fail(`Mailgun: expected o:tracking-opens="no" form field, missing`);
  else ok(`Mailgun: o:tracking-opens="no" present`);

  // Click-tracking should remain ON.
  if (!/o:tracking-clicks["']\s*,\s*["']yes["']/.test(mg)) {
    fail(`Mailgun: o:tracking-clicks should be "yes" (we don't rewrite links on MG path)`);
  } else ok(`Mailgun: o:tracking-clicks="yes" preserved`);
}

// ---- SendGrid ------------------------------------------------------------
const sg = readFileSync(resolve("server/providers/sendgrid.ts"), "utf8");
{
  // open_tracking.enable MUST be false. Allow whitespace/comments between
  // the key and the literal.
  const enableTrue = /open_tracking\s*:\s*\{\s*enable\s*:\s*true\s*\}/.test(sg);
  if (enableTrue) fail(`SendGrid has open_tracking.enable: true`);
  else ok(`SendGrid: open_tracking.enable: true not present`);

  const enableFalse = /open_tracking\s*:\s*\{\s*enable\s*:\s*false\s*\}/.test(sg);
  if (!enableFalse) fail(`SendGrid: expected open_tracking.enable: false, missing`);
  else ok(`SendGrid: open_tracking.enable: false present`);

  // Click-tracking should remain ON.
  const clickOn = /click_tracking\s*:\s*\{\s*enable\s*:\s*true\s*\}/.test(sg);
  if (!clickOn) fail(`SendGrid: click_tracking.enable: true should remain (we don't rewrite links on SG path)`);
  else ok(`SendGrid: click_tracking.enable: true preserved`);
}

if (failures > 0) {
  console.error(`\n[test-provider-open-tracking-disabled] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-provider-open-tracking-disabled] PASS\n`);
