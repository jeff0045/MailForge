/**
 * Regression: request logger redacts secrets before stdout (audit W5, 2026-06-22).
 *
 * The API request logger previews each JSON response to stdout. Without redaction,
 * any endpoint returning an API key / SMTP password / DKIM private key / session
 * token / Cloudflare/OVH credential writes that secret to the console (and from
 * there to log shippers / disk). redactForLog recursively replaces values for a
 * deny-list of sensitive keys with "[REDACTED]" before the preview is built.
 *
 * Locks the invariants:
 *   [A] the logger pipes the captured JSON body through redactForLog (not raw
 *       JSON.stringify) before logging.
 *   [B] the deny-list covers the high-value credential keys.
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
const rawSrc = readFileSync(join(process.cwd(), "server/index.ts"), "utf8");
// Strip comments so the explanatory note documenting the removed footgun
// (which quotes the old `JSON.stringify(capturedJsonResponse)`) doesn't trip the
// "raw stringify not used" assertion below.
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/([^:])\/\/[^\n]*/g, "$1")
    .replace(/^\s*\/\/[^\n]*/gm, "");
}
const src = stripComments(rawSrc);

console.log("[A] preview goes through redactForLog, not raw stringify");
assert(/JSON\.stringify\(\s*redactForLog\(/.test(src), "preview = JSON.stringify(redactForLog(...))");
assert(!/JSON\.stringify\(\s*capturedJsonResponse\s*\)/.test(src), "raw JSON.stringify(capturedJsonResponse) is NOT used for the log preview");
assert(/function redactForLog\(/.test(src), "redactForLog is defined");

console.log("[B] deny-list covers high-value credential keys");
const denyStart = src.indexOf("REDACTED_KEYS");
const denyBlock = src.slice(denyStart, src.indexOf("function redactForLog", denyStart));
for (const k of ["apikey", "password", "secret", "token", "private_key", "session_secret", "authorization"]) {
  assert(denyBlock.includes(`"${k}"`), `deny-list includes "${k}"`);
}

if (failed > 0) {
  console.error(`\nREQUEST-LOGGER-REDACTS-SECRETS GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nrequest-logger-redacts-secrets: all assertions passed");
