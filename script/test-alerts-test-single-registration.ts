/**
 * Regression (audit 2026-06-10): POST /api/alerts/test must be registered
 * EXACTLY ONCE.
 *
 * Express keeps only the LAST handler registered for a given method+path.
 * Previously two `app.post("/api/alerts/test", …)` registrations existed; the
 * second shadowed the first and, critically, did NOT pass the `bypass
 * deduplication` flag — so an operator's test alert was swallowed by the dedup
 * window and the alerting integration looked broken. This locks the single
 * registration and asserts it keeps the dedup-bypass argument.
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

// Strip comments so explanatory notes that mention the old duplicate
// registration are not miscounted as live registrations.
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/([^:])\/\/[^\n]*/g, "$1")
    .replace(/^\s*\/\/[^\n]*/gm, "");
}

console.log("[A] /api/alerts/test registered exactly once");
const routesSrc = stripComments(readFileSync(join(repoRoot, "server/routes.ts"), "utf8"));
const matches = routesSrc.match(/app\.post\(\s*["']\/api\/alerts\/test["']/g) || [];
assert(
  matches.length === 1,
  `exactly one app.post("/api/alerts/test") registration (found ${matches.length})`,
);

console.log("[B] the surviving handler bypasses deduplication");
// The intended handler calls sendAlert(..., true) to bypass the dedup window
// so test alerts always fire. Find the handler body and assert the bypass.
const handlerIdx = routesSrc.indexOf('app.post("/api/alerts/test"');
assert(handlerIdx !== -1, "found the /api/alerts/test handler");
if (handlerIdx !== -1) {
  const body = routesSrc.slice(handlerIdx, handlerIdx + 900);
  assert(
    /sendAlert\([\s\S]*?\}\s*,\s*true\s*\)/.test(body),
    "handler calls sendAlert(..., true) to bypass deduplication",
  );
}

if (failed === 0) {
  console.log("\nPASS: /api/alerts/test single registration locked.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
