/**
 * Regression: circuit-breaker latch fix (2026-06) — a node paused BY THE
 * BREAKER must be able to auto-recover after its cooldown elapses, instead of
 * staying `paused` forever (the latch that left SES + Mailgun dead for ~2
 * weeks after a single reputation trip).
 *
 * Locks the invariants that make the recovery both effective AND safe:
 *
 *   [A] circuit-breaker.ts has a `recoverElapsedBreakerPauses` sweep, gated
 *       behind OVH_BREAKER_AUTO_RECOVERY (so ops controls rollout), and it is
 *       invoked from runAutoEvaluation (so it actually runs on the 5-min loop).
 *   [B] Recovery is reconstructed from PERSISTED state (audit_log +
 *       ip_actions), not the in-memory state map — so it survives PM2 restarts.
 *   [C] It only recovers a pause that has a correlated `circuit_breaker_trip`
 *       beside the latest `node_status_paused` audit row — i.e. it must NEVER
 *       auto-resume a node a human deliberately paused.
 *   [D] Recovery returns the node to HALF-OPEN (not full trust) and respects
 *       the trip's persisted cooldownUntil before probing back.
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

const src = read("server/services/circuit-breaker.ts");

console.log("[A] recovery sweep exists, is flag-gated, and is wired into the eval loop");
assert(
  /private\s+async\s+recoverElapsedBreakerPauses\s*\(/.test(src),
  "defines recoverElapsedBreakerPauses()",
);
assert(
  /OVH_BREAKER_AUTO_RECOVERY/.test(src),
  "recovery is gated behind OVH_BREAKER_AUTO_RECOVERY",
);
assert(
  /this\.recoverElapsedBreakerPauses\s*\(/.test(src),
  "recoverElapsedBreakerPauses is invoked (from runAutoEvaluation)",
);
{
  // The invocation must be inside runAutoEvaluation so the sweep runs on the timer.
  const runIdx = src.indexOf("private async runAutoEvaluation");
  const callIdx = src.indexOf("this.recoverElapsedBreakerPauses(");
  assert(runIdx >= 0 && callIdx > runIdx, "the invocation lives inside runAutoEvaluation");
}

console.log("[B] reconstructs trip state from persisted DB rows (survives restart)");
assert(/from\(auditLog\)/.test(src), "reads from audit_log");
assert(/from\(ipActions\)/.test(src), "reads from ip_actions");
assert(
  /node_status_paused/.test(src) && /node_status_active/.test(src),
  "inspects the latest node status-change audit rows",
);

console.log("[C] human-pause guard: only recovers a breaker-owned pause");
assert(
  /circuit_breaker_trip/.test(src),
  "correlates the pause with a circuit_breaker_trip ip_action",
);
{
  // There must be an early-out when no correlated trip is found.
  assert(
    /if\s*\(\s*!\s*trip\s*\)\s*continue/.test(src),
    "skips (continue) when no correlated breaker trip exists beside the pause",
  );
  assert(
    /lastStatus\.action\s*!==\s*"node_status_paused"/.test(src),
    "skips when the latest status change is not a pause",
  );
}

console.log("[D] recovers into half-open and respects persisted cooldown");
assert(
  /circuit_breaker_auto_probe/.test(src),
  "writes a circuit_breaker_auto_probe ip_action audit trail",
);
assert(
  /state\.state\s*=\s*"half_open"/.test(src),
  "returns the node to half-open (not full trust)",
);
assert(
  /cooldownUntil/.test(src) && /Date\.now\(\)\s*<\s*cooldownUntil/.test(src),
  "honours the trip's persisted cooldownUntil before probing back",
);
assert(
  /status:\s*"active"/.test(src),
  "flips DB node status back to active so the dispatcher pool re-includes it",
);

if (failed > 0) {
  console.error(`\nFAILED: ${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nPASS: circuit-breaker auto-recovery invariants hold");
