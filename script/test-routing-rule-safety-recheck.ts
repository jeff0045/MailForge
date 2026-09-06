/**
 * Regression: routing rule safety recheck (audit 2026-06-22).
 *
 * DB `routing_rules` override ALL in-code routing. Before this fix a manual rule
 * (use_node/use_domain/use_pool/etc.) could pin sends onto a node/domain that was
 * over its hourly/daily warmup cap or under a reputation soft-drain throttle —
 * silently bypassing every deliverability guardrail.
 *
 * Locks the invariants so this cannot regress:
 *   [A] route() runs every rule-produced decision through
 *       isDecisionWithinSafetyLimits() and SKIPS the rule (continue) when unsafe,
 *       falling through to the next rule / capacity-aware defaultRouting.
 *   [B] Capacity is a SINGLE SOURCE OF TRUTH: isNodeWithinCapacity /
 *       isDomainWithinCapacity / isDecisionWithinSafetyLimits exist and the other
 *       routing paths (defaultRouting, getBestDomainForNode, getBestNodeForDomain)
 *       reuse them rather than re-implementing inline cap checks.
 *   [C] Node capacity honors the reputation throttle factor (effective caps =
 *       maxPer* * factor) with a fail-safe to 1.0 so a bad factor never halts sends.
 *
 * Pure unit test: no DB, source-grep only. Exits 0 on pass, 1 on any fail.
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

const src = read("server/services/routing-engine.ts");

console.log("[A] route() rechecks every rule decision and falls back when unsafe");
// The rule-match branch must gate on isDecisionWithinSafetyLimits before returning.
const ruleBranch = src.slice(src.indexOf("for (const rule of enabledRules)"), src.indexOf("return this.defaultRouting"));
assert(
  /if\s*\(\s*decision\s*\)/.test(ruleBranch),
  "rule loop checks for a produced decision",
);
assert(
  /if\s*\(\s*!this\.isDecisionWithinSafetyLimits\(\s*decision\s*\)\s*\)/.test(ruleBranch),
  "rule decision is validated via isDecisionWithinSafetyLimits()",
);
assert(
  /isDecisionWithinSafetyLimits[\s\S]{0,400}?continue\s*;/.test(ruleBranch),
  "unsafe rule decision falls through (continue) instead of returning",
);
// recordRuleMatch/return must come AFTER the safety check, not before it.
assert(
  ruleBranch.indexOf("isDecisionWithinSafetyLimits") < ruleBranch.indexOf("recordRuleMatch"),
  "safety recheck happens before recordRuleMatch/return",
);

console.log("[B] capacity helpers are the single source of truth");
assert(
  /private\s+isNodeWithinCapacity\s*\(/.test(src),
  "isNodeWithinCapacity helper exists",
);
assert(
  /private\s+isDomainWithinCapacity\s*\(/.test(src),
  "isDomainWithinCapacity helper exists",
);
assert(
  /private\s+isDecisionWithinSafetyLimits\s*\(/.test(src),
  "isDecisionWithinSafetyLimits helper exists",
);
assert(
  /isDecisionWithinSafetyLimits[\s\S]{0,160}isNodeWithinCapacity[\s\S]{0,80}isDomainWithinCapacity/.test(src),
  "isDecisionWithinSafetyLimits composes the node + domain helpers",
);
// The other routing paths must REUSE the helpers (no duplicated inline cap math).
const defaultRouting = src.slice(src.indexOf("private async defaultRouting"), src.indexOf("private calculateCandidateScore"));
assert(
  /activeNodes\.filter\(n\s*=>\s*this\.isNodeWithinCapacity\(n\)\)/.test(defaultRouting),
  "defaultRouting reuses isNodeWithinCapacity",
);
assert(
  /activeDomains\.filter\(d\s*=>\s*this\.isDomainWithinCapacity\(d\)\)/.test(defaultRouting),
  "defaultRouting reuses isDomainWithinCapacity",
);
const bestDomain = src.slice(src.indexOf("private getBestDomainForNode"), src.indexOf("private getBestNodeForDomain"));
assert(
  /this\.isDomainWithinCapacity\(d\)/.test(bestDomain),
  "getBestDomainForNode reuses isDomainWithinCapacity",
);
const bestNode = src.slice(src.indexOf("private getBestNodeForDomain"), src.indexOf("private selectNodeByCapacity"));
assert(
  /this\.isNodeWithinCapacity\(n\)/.test(bestNode),
  "getBestNodeForDomain reuses isNodeWithinCapacity",
);
// Guard against a regression that re-inlines raw cap comparisons outside the helpers.
const helperFree = src
  .replace(/private\s+isNodeWithinCapacity[\s\S]*?\n  }\n/, "")
  .replace(/private\s+isDomainWithinCapacity[\s\S]*?\n  }\n/, "");
assert(
  !/>=\s*node\.maxPerDay/.test(helperFree) && !/>=\s*n\.maxPerDay/.test(helperFree),
  "no inline maxPerDay capacity check outside the helper",
);

console.log("[C] node capacity honors the reputation throttle factor, fail-safe to 1.0");
assert(
  /private\s+getThrottleFactor\s*\(/.test(src),
  "getThrottleFactor helper exists",
);
assert(
  /reputationThrottleFactor/.test(src),
  "throttle factor sourced from node.reputationThrottleFactor",
);
assert(
  /maxPerHour\s*\*\s*throttle/.test(src) && /maxPerDay\s*\*\s*throttle/.test(src),
  "effective hourly + daily caps are scaled by the throttle factor",
);
assert(
  /!Number\.isFinite\(f\)\s*\|\|\s*f\s*<=\s*0\s*\|\|\s*f\s*>\s*1[\s\S]{0,40}return\s+1/.test(src),
  "bad/missing factor fails safe to 1.0 (never halts sending)",
);

if (failed > 0) {
  console.error(`\nROUTING SAFETY RECHECK GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nrouting-rule-safety-recheck: all assertions passed");
