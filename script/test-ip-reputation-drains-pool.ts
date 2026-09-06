/**
 * Regression guard: a burned IP must be removed from rotation, not merely
 * down-weighted.
 *
 * Per-IP reputation protects the sending pool at the infrastructure layer:
 * infrastructure-lifecycle-manager.ts evaluates each node's IP reputation and
 * smart-ip-pool-manager.ts auto-DRAINS a node whose reputation falls below the
 * threshold. This is stronger than only subtracting points inside per-send
 * candidate scoring (where a low-but-nonzero score could still win a pool with
 * no healthy alternative and keep sending from a damaged IP). The invariant:
 * the reputation -> drain path must stay wired so a burned IP stops sending.
 *
 * Pure source-grep: fails before the drain wiring can be removed.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-ip-reputation-drains-pool]");

const pool = readFileSync(resolve("server/services/smart-ip-pool-manager.ts"), "utf8");
const lifecycle = readFileSync(resolve("server/services/infrastructure-lifecycle-manager.ts"), "utf8");

// 1. Reputation is read from the persisted ipReputationScores table.
if (!/ipReputationScores/.test(pool)) {
  fail(`smart-ip-pool-manager must read ipReputationScores`);
} else ok(`pool manager reads ipReputationScores`);

// 2. There is an explicit auto-drain-by-reputation path.
if (!/autoDrainByReputation/.test(pool)) {
  fail(`smart-ip-pool-manager must keep autoDrainByReputation (burned IP -> drained)`);
} else ok(`autoDrainByReputation present (burned IP removed from rotation)`);

// 3. Lifecycle manager evaluates per-node IP reputation and persists scores.
if (!/evaluateIpReputation/.test(lifecycle)) {
  fail(`infrastructure-lifecycle-manager must keep evaluateIpReputation`);
} else ok(`evaluateIpReputation present`);
if (!/ipReputationScores/.test(lifecycle)) {
  fail(`infrastructure-lifecycle-manager must persist to ipReputationScores`);
} else ok(`lifecycle manager persists reputation scores`);

if (failures > 0) {
  console.error(`\n[test-ip-reputation-drains-pool] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-ip-reputation-drains-pool] PASS\n`);
