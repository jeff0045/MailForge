/**
 * B-AUDIT-2026-05-22 (round 3) regression: no `await import(...)` inside
 * per-recipient or per-DNS-query hot paths.
 *
 * Dynamic imports are convenient for breaking circular deps, but inside a
 * loop that fires once per email or once per blacklist lookup they force
 * the JS engine to re-resolve the module on every iteration. We caught
 * five live offenders during the round-3 audit (email-sender × 2,
 * multi-node-processor × 2, ip-reputation × 1). This test locks in the
 * hoisted-import shape so they don't silently regress.
 *
 * Run: npx tsx script/test-no-dynamic-imports-in-hotpath.ts
 */
import { readFileSync } from "fs";

const failures: string[] = [];

function assertNoDynImport(file: string, modulePattern: RegExp, label: string) {
  // Strip line comments (// ...) and block comments (/* ... */) so the
  // explanatory comments documenting the pre-fix offender don't trip the
  // grep. We only care about live code.
  const src = readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");
  const dynImportPattern = new RegExp(
    String.raw`await\s+import\(\s*['"]` + modulePattern.source + String.raw`['"]\s*\)`,
    "g",
  );
  const matches = src.match(dynImportPattern);
  if (matches && matches.length > 0) {
    failures.push(`FAIL: ${file} still has \`await import(${label})\` in hot path (${matches.length}× match)`);
  } else {
    console.log(`OK:   ${file} — no \`await import(${label})\` (hoisted)`);
  }
}

// 1. ip-reputation: must use hoisted `import { promises as dnsPromises } from "dns"`
assertNoDynImport("server/services/ip-reputation.ts", /dns/, '"dns"');

// 2. email-sender: must NOT dynamic-import unsubscribe-token or dispatch-finalizer
assertNoDynImport("server/services/email-sender.ts", /\.\.\/utils\/unsubscribe-token/, '"../utils/unsubscribe-token"');
assertNoDynImport("server/services/email-sender.ts", /\.\/dispatch-finalizer/, '"./dispatch-finalizer"');

// 3. multi-node-processor: must NOT dynamic-import dispatch-finalizer or email-tracking
assertNoDynImport("server/services/multi-node-processor.ts", /\.\/dispatch-finalizer/, '"./dispatch-finalizer"');
assertNoDynImport("server/services/multi-node-processor.ts", /\.\/email-tracking/, '"./email-tracking"');

if (failures.length > 0) {
  console.error("\n" + failures.join("\n"));
  process.exit(1);
}
console.log("\n[test-no-dynamic-imports-in-hotpath] PASS");
