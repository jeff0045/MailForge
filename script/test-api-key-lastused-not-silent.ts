/**
 * Regression guard: updateApiKeyLastUsed silent swallow (audit 2026-07-11).
 *
 * Both auth middlewares fire-and-forget updateApiKeyLastUsed — that's fine
 * (lastUsed is advisory; auth must not block on it) — but the old code used
 * `.catch(() => {})`, which silently ate every DB error. A broken lastUsed
 * write (bad column, pool exhaustion, permission drift) would never surface
 * anywhere. The fix keeps fire-and-forget but logs the failure.
 *
 * Pure source-grep test. Exit 0/1.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-api-key-lastused-not-silent]");

const src = readFileSync(resolve("server/index.ts"), "utf8");

// [A] No silent-swallow catch on updateApiKeyLastUsed anywhere.
if (/updateApiKeyLastUsed\([^)]*\)\.catch\(\(\) => \{\}\)/.test(src)) {
  fail("silent .catch(() => {}) is back on updateApiKeyLastUsed");
} else {
  ok("no silent .catch(() => {}) on updateApiKeyLastUsed");
}

// [B] Both call sites still exist and both log the failure.
const calls = src.match(/updateApiKeyLastUsed\(apiKey\.id\)\.catch\(/g) || [];
if (calls.length >= 2) ok(`updateApiKeyLastUsed fire-and-forget present at ${calls.length} auth sites`);
else fail(`expected >= 2 updateApiKeyLastUsed call sites, found ${calls.length}`);

const logged = src.match(/updateApiKeyLastUsed failed/g) || [];
if (logged.length >= 2) ok(`failure logging present at ${logged.length} sites`);
else fail(`expected >= 2 "updateApiKeyLastUsed failed" log messages, found ${logged.length}`);

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
