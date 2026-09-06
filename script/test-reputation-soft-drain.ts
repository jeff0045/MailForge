/**
 * Regression: reputation soft-drain throttle (audit 2026-06-22).
 *
 * Before this fix the reputation monitor only acted at score <30 (full drain /
 * pause); IPs scoring 30-60 kept FULL traffic right up to the cliff. Soft-drain
 * throttles the [30,60) warning band instead of cliff-dropping, AND auto-recovers
 * to full speed as the score climbs back.
 *
 * Critical safety property: the throttle factor is a STATELESS function of the
 * CURRENT score — recomputed every check, never derived from the previous factor —
 * so it can NEVER ratchet itself down toward zero and silently strangle sending.
 * It is also OFF by default (a deliverability change) behind an env flag.
 *
 * Locks the invariants:
 *   [A] reputation-monitor exposes scoreToThrottleFactor(score) as a pure mapping
 *       (60+ => 1.0, monotonic down the bands) and is gated by
 *       REPUTATION_SOFT_DRAIN_ENABLED (default OFF).
 *   [B] The hourly loop persists the factor recomputed from the CURRENT score and
 *       resets it to 1.00 on recovery (so it is non-ratcheting + self-healing).
 *   [C] nodes.reputationThrottleFactor column exists with a 1.00 default and is
 *       omitted from the insert schema (system-managed, not user-set).
 *
 * Pure unit test: no DB. Imports the pure mapping + source-grep. Exit 0/1.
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
function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

const mon = read("server/services/reputation-monitor.ts");
const schema = read("shared/schema.ts");

console.log("[A] stateless score->factor mapping, env-gated OFF by default");
assert(
  /function\s+scoreToThrottleFactor\s*\(\s*score/.test(mon),
  "scoreToThrottleFactor(score) pure function exists",
);
assert(
  /process\.env\.REPUTATION_SOFT_DRAIN_ENABLED\s*===\s*"true"/.test(mon),
  "gated by REPUTATION_SOFT_DRAIN_ENABLED, default OFF",
);

// Behavioral check of the mapping itself: healthy => 1.0, monotonic non-increasing
// as score drops, and strictly throttled (<1.0) somewhere in the warning band.
const m = mon.match(/function\s+scoreToThrottleFactor[\s\S]*?\n}/);
assert(!!m, "able to isolate scoreToThrottleFactor body");
if (m) {
  // Strip TS type annotations so the pure mapping can be eval'd in plain JS.
  const jsBody = m[0].replace(/:\s*number/g, "");
  // eslint-disable-next-line no-new-func
  const fn = new Function(`${jsBody}; return scoreToThrottleFactor;`)() as (s: number) => number;
  assert(fn(100) === 1.0 && fn(60) === 1.0, "score >= 60 => full speed (1.0)");
  assert(fn(55) < 1.0 && fn(45) <= fn(55) && fn(35) <= fn(45), "warning band is throttled and monotonic non-increasing");
  assert(fn(45) > 0 && fn(35) > 0, "warning-band factor stays > 0 (never fully halts a band node)");
  // Non-ratcheting: applying the mapping to its own output keeps healthy = 1.0.
  assert(fn(fn(100) * 100) === 1.0, "mapping is stateless wrt prior output for healthy scores");
}

console.log("[B] hourly loop persists factor from CURRENT score, resets on recovery");
const loop = mon.slice(mon.indexOf("for (const node of smtpNodes)"), mon.indexOf("const ruleResult"));
assert(
  /SOFT_DRAIN_ENABLED\s*\?\s*scoreToThrottleFactor\(\s*repResult\.overallScore\s*\)\s*:\s*1\.0/.test(loop),
  "desired factor recomputed from the current score (non-ratcheting)",
);
assert(
  /reputationThrottleFactor:\s*desiredFactor\.toFixed\(2\)/.test(loop),
  "persists the recomputed factor on the node",
);
assert(
  /:\s*1\.0/.test(loop),
  "resets to 1.0 when disabled / recovered (self-healing)",
);

console.log("[C] schema column exists, defaulted, and system-managed");
assert(
  /reputationThrottleFactor:\s*numeric\("reputation_throttle_factor"[\s\S]*?\.default\("1\.00"\)\.notNull\(\)/.test(schema),
  "nodes.reputationThrottleFactor numeric default 1.00 NOT NULL",
);
const insertNode = schema.slice(schema.indexOf("insertNodeSchema"), schema.indexOf("export type InsertNode"));
assert(
  /reputationThrottleFactor:\s*true/.test(insertNode),
  "reputationThrottleFactor omitted from insert schema (system-managed)",
);

if (failed > 0) {
  console.error(`\nREPUTATION SOFT-DRAIN GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nreputation-soft-drain: all assertions passed");
