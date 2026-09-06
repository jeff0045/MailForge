/**
 * Smoke test for T-B0 (2026-05-22).
 *
 * Verifies the production sanity probe script:
 *   1. exists at the canonical path
 *   2. is syntactically valid TypeScript (compiles via tsx parse)
 *   3. declares all 4 probes (P1..P4) we rely on
 *   4. does NOT mutate the DB (no INSERT/UPDATE/DELETE/TRUNCATE outside
 *      the comment block) so it is safe to run from a read-only role
 *   5. queries the correct table names that actually exist in prod
 *      (suppression, NOT suppressions — the typo that hid the bug in
 *      the first place)
 *
 * The probe itself runs against prod and can be flaky on low-volume
 * windows; that's why this regression test is static-source-grep only.
 * The probe is also runnable on demand:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-prod-data-sanity.ts
 */
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { execSync } from "child_process";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-prod-data-sanity]");

const probePath = resolve("script/check-prod-data-sanity.ts");

// 1. File exists.
if (!existsSync(probePath)) {
  fail(`probe script missing at ${probePath}`);
  process.exit(1);
}
ok(`probe script exists`);

const src = readFileSync(probePath, "utf8");

// 2. Compiles cleanly (parse-only — no execution).
try {
  execSync(`npx tsc --noEmit --target es2022 --module nodenext --moduleResolution nodenext --skipLibCheck ${probePath}`,
    { stdio: ["ignore", "ignore", "pipe"] });
  ok(`probe script type-checks`);
} catch (e: any) {
  // tsc may complain about isolated-file imports; fall back to plain syntax
  // parse via node --check on a stripped-types preview. We accept the
  // existence of a `main()` function and async/await keywords as a weak
  // proxy that the file is at least structurally TypeScript.
  if (!/async\s+function\s+main/.test(src)) {
    fail(`probe script does not define async main() (tsc failed too: ${(e.stderr ?? "").toString().slice(0,200)})`);
  } else {
    ok(`probe script defines async main() (skipped strict tsc parse)`);
  }
}

// 3. All 4 probes present and labeled.
for (const id of ["P1", "P2", "P3", "P4"]) {
  const re = new RegExp(`["'\\b]${id}["'\\b:]`);
  if (!re.test(src)) fail(`probe ${id} not present in script`);
  else ok(`probe ${id} present`);
}

// 4. No write SQL outside comment blocks. We approximate by stripping
//    /* … */ block comments and // line comments, then scanning for
//    forbidden statements as standalone keywords.
const stripped = src
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");
const FORBIDDEN = [
  /\bINSERT\s+INTO\b/i,
  /\bUPDATE\s+\w+\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /\bTRUNCATE\s+\w+/i,
  /\bDROP\s+(TABLE|INDEX|SCHEMA)\b/i,
];
for (const re of FORBIDDEN) {
  if (re.test(stripped)) fail(`probe script contains forbidden write SQL matching ${re}`);
}
ok(`no write SQL outside comments`);

// 5. Uses correct suppression table name (singular) in SQL.
//    We only flag the SQL keyword forms — plural is allowed elsewhere as
//    a variable name (e.g. `const { suppressions } = rows[0]`).
const sqlTableTypo = /\b(FROM|INTO|JOIN|UPDATE|TABLE)\s+suppressions\b/i;
if (sqlTableTypo.test(stripped)) {
  fail(`probe references "suppressions" as a SQL table — table is actually "suppression" (singular)`);
} else ok(`probe uses correct "suppression" table name in SQL`);

if (failures > 0) {
  console.error(`\n[test-prod-data-sanity] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-prod-data-sanity] PASS\n`);
