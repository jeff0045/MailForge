/**
 * Regression: Mailgun no global-key fallback when a node key IS configured (audit W5, 2026-06-22).
 *
 * A node that configured its own credential — a literal apiKey OR an `ENV:VAR`
 * reference — must NEVER silently fall back to the global MAILGUN_API_KEY. Pre-fix
 * an `ENV:` ref pointing at an unset/typo'd var resolved to null and then dropped
 * through to the global account key, sending that node's mail through the WRONG
 * Mailgun account and cross-contaminating brand/IP reputation. The global fallback
 * is only legitimate when the node has NO credential configured at all.
 *
 * Locks the invariants:
 *   [A] the provider records whether the node had an explicit key (hadExplicitKey).
 *   [B] the global-env fallback is gated on !hadExplicitKey (NOT just !apiKey).
 *   [C] when a key was configured but resolved empty, send returns an error
 *       rather than reaching the global fallback.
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
const src = readFileSync(join(process.cwd(), "server/providers/mailgun.ts"), "utf8");

console.log("[A] provider treats a PRESENT apiKey field as explicit (even if empty)");
// Must key off field presence (node.apiKey != null), NOT truthiness (!!apiKey) —
// otherwise an empty-string/whitespace configured key falls through to the global
// account key (cross-account credential leak).
assert(/const hadExplicitKey\s*=\s*node\.apiKey\s*!=\s*null/.test(src), "hadExplicitKey = node.apiKey != null (presence, not truthiness)");
assert(!/const hadExplicitKey\s*=\s*!!\s*apiKey/.test(src), "hadExplicitKey is NOT derived from !!apiKey (would leak on empty key)");

console.log("[B] global fallback gated on !hadExplicitKey");
const fbIdx = src.indexOf("process.env.MAILGUN_API_KEY");
assert(fbIdx > -1, "global MAILGUN_API_KEY fallback still present for no-key nodes");
// The fallback block must be guarded by !hadExplicitKey.
assert(/if\s*\(\s*!apiKey\s*&&\s*!hadExplicitKey\s*\)/.test(src), "fallback block requires !apiKey && !hadExplicitKey");
// Must NOT have a bare `if (!apiKey)` immediately wrapping the global fallback.
const bareFallback = /if\s*\(\s*!apiKey\s*\)\s*\{\s*apiKey\s*=\s*isEuRegion/.test(src);
assert(!bareFallback, "no bare `if (!apiKey)` global fallback (would ignore configured keys)");

console.log("[C] configured-but-empty key returns an error, not the global key");
assert(/hadExplicitKey\s*\?/.test(src) && /refusing to fall back/.test(src), "error path refuses fallback when a key was configured");

if (failed > 0) {
  console.error(`\nMAILGUN-NO-TOKEN-FALLBACK-WITH-KEY GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nmailgun-no-token-fallback-with-key: all assertions passed");
