/**
 * Regression: unsubscribe-token secret required in prod (audit W5, 2026-06-22).
 *
 * The unsub-token HMAC key gates whether an attacker can forge any contact's
 * one-click unsubscribe URL (list pollution / spam-complaint sabotage). A baked-in
 * default key is public knowledge. In production the app MUST refuse to start with
 * the default — UNSUBSCRIBE_SECRET (or SESSION_SECRET) must be set.
 *
 * Locks the invariants (static [A]/[B] + behavioural [C]):
 *   [A] the secret resolves from UNSUBSCRIBE_SECRET || SESSION_SECRET.
 *   [B] when neither is set AND NODE_ENV==='production', resolution throws (no
 *       hardcoded prod key path).
 *   [C] runtime: with no secrets + production, importing/resolving throws; with a
 *       secret set it returns that secret.
 *
 * Exit 0/1.
 */
import { readFileSync } from "fs";
import { join } from "path";

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  FAIL: ${msg}`); failed++; }
  else { console.log(`  ok   ${msg}`); }
}
const src = readFileSync(join(process.cwd(), "server/utils/unsubscribe-token.ts"), "utf8");

console.log("[A] secret sourced from UNSUBSCRIBE_SECRET || SESSION_SECRET");
assert(/process\.env\.UNSUBSCRIBE_SECRET\s*\|\|\s*process\.env\.SESSION_SECRET/.test(src), "reads UNSUBSCRIBE_SECRET || SESSION_SECRET");

console.log("[B] production throws when neither secret is set");
assert(/NODE_ENV\s*===\s*["']production["']/.test(src), "checks NODE_ENV === 'production'");
assert(/throw new Error\(/.test(src), "throws in the unset-prod branch");
// The old hardcoded prod default must be gone (any dev-only key must be clearly marked).
assert(!/["']mailforge-unsub-default-key-2024["']/.test(src), "old hardcoded prod default key removed");

console.log("[C] runtime behaviour — actually import the module in isolated child procs");
// Execute the REAL module (not a mirror) in separate processes so implementation
// drift can't pass the guard. The module resolves UNSUB_SECRET at import time, so
// importing it under prod-with-no-secret must throw.
import { execFileSync } from "child_process";

function runImport(env: Record<string, string | undefined>): { ok: boolean; out: string } {
  // Build a clean env: start from current, then delete/override the keys we care
  // about so an ambient SESSION_SECRET in this shell can't mask the prod throw.
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) childEnv[k] = v;
  for (const k of ["UNSUBSCRIBE_SECRET", "SESSION_SECRET", "NODE_ENV"]) delete childEnv[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  const code = `import("${join(process.cwd(), "server/utils/unsubscribe-token.ts").replace(/\\/g, "/")}").then(()=>{console.log("IMPORT_OK");process.exit(0)}).catch(e=>{console.error("IMPORT_THREW:"+(e&&e.message));process.exit(7)})`;
  try {
    const out = execFileSync("npx", ["tsx", "-e", code], { env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out };
  } catch (e: any) {
    return { ok: false, out: `${e.stdout || ""}${e.stderr || ""}` };
  }
}

const prodNoSecret = runImport({ NODE_ENV: "production" });
assert(!prodNoSecret.ok && /IMPORT_THREW/.test(prodNoSecret.out), "module import THROWS in production with no secret set");

const prodWithSecret = runImport({ NODE_ENV: "production", SESSION_SECRET: "ci-guard-test-secret" });
assert(prodWithSecret.ok && /IMPORT_OK/.test(prodWithSecret.out), "module imports cleanly in production when SESSION_SECRET is set");

const devNoSecret = runImport({ NODE_ENV: "development" });
assert(devNoSecret.ok && /IMPORT_OK/.test(devNoSecret.out), "module imports in development even with no secret (dev throwaway key)");

if (failed > 0) {
  console.error(`\nUNSUBSCRIBE-SECRET-REQUIRED-IN-PROD GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nunsubscribe-secret-required-in-prod: all assertions passed");
