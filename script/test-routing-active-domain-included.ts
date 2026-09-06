/**
 * Regression guard: routing-engine includes warmupStatus 'active' (2026-07-05).
 *
 * Latent bug: RoutingEngine.route() built its candidate domain set from only
 * warmupStatus 'warming' | 'ready', and the scoring branch only treated 'ready'
 * as complete. Every fully-warmed production sender carries warmupStatus
 * 'active'. If the (currently unscheduled) email-sender routing path is
 * reactivated, route() would return null for every recipient — a total send
 * outage — because no domain would ever be a candidate.
 *
 * Fix: include 'active' in both the candidate filter and the scoring branch.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-routing-active-domain-included]");

const src = readFileSync(resolve("server/services/routing-engine.ts"), "utf8");

const filterOk = /activeDomains\s*=\s*domains\.filter\([\s\S]*?warmupStatus\s*===\s*"active"[\s\S]*?\)/.test(src);
if (!filterOk) fail("activeDomains candidate filter no longer includes warmupStatus 'active'");
else ok("activeDomains candidate filter includes 'active'");

const scoreOk = /warmupStatus\s*===\s*"ready"\s*\|\|\s*domain\.warmupStatus\s*===\s*"active"/.test(src);
if (!scoreOk) fail("scoring no longer treats 'active' warmup as complete (+30)");
else ok("scoring treats 'active' as warmup:complete");

if (failures > 0) {
  console.error(`\n[test-routing-active-domain-included] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log("\n[test-routing-active-domain-included] PASS\n");
