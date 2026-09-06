/**
 * Regression guard: circuit-breaker auto-recovery actor stamp (audit 2026-07-11).
 *
 * The breaker's auto-recovery sweep resumes paused nodes after cooldown. It
 * must NEVER resume a node a human paused for maintenance. The pre-existing
 * defence was time-correlation only: "a circuit_breaker_trip ip_actions row
 * within [-5s, +60s] of the pause". That misfires when a trip lands near a
 * HUMAN pause — e.g. bounce webhooks trip the breaker seconds after an
 * operator paused the node; the sweep would then treat the operator's pause
 * as breaker-owned and un-pause a node under maintenance.
 *
 * The breaker stamps its own pauses with actor "system:circuit-breaker",
 * persisted into the audit row's ipAddress column (see storage.updateNode:
 * `ipAddress: context?.ipAddress ?? context?.actor ?? null`). Auto-recovery
 * must require that stamp IN ADDITION to the time-correlation check.
 *
 * Pure source-grep test. Exit 0/1.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-breaker-recovery-actor-stamp]");

const cb = readFileSync(resolve("server/services/circuit-breaker.ts"), "utf8");
const st = readFileSync(resolve("server/storage.ts"), "utf8");

// [A] Recovery sweep requires the breaker actor stamp on the pause audit row.
if (/lastStatus\.ipAddress !== ["']system:circuit-breaker["']/.test(cb)) {
  ok('auto-recovery requires lastStatus.ipAddress === "system:circuit-breaker"');
} else {
  fail("auto-recovery no longer checks the system:circuit-breaker actor stamp on the pause audit row");
}

// [B] The stamp check must run BEFORE the trip-correlation query WITHIN the
// recovery sweep (anchor on the pause-ownership check so unrelated uses of
// "circuit_breaker_trip" elsewhere in the file don't confuse the ordering).
const sweepAnchor = cb.indexOf('lastStatus.action !== "node_status_paused"');
if (sweepAnchor === -1) {
  fail("recovery sweep anchor (node_status_paused ownership check) not found");
} else {
  const sweep = cb.slice(sweepAnchor, sweepAnchor + 4000);
  const stampIdx = sweep.indexOf('lastStatus.ipAddress !== "system:circuit-breaker"');
  const tripIdx = sweep.indexOf('"circuit_breaker_trip"');
  if (stampIdx !== -1 && tripIdx !== -1 && stampIdx < tripIdx) ok("actor-stamp check runs before trip-correlation in the recovery sweep");
  else fail(`actor-stamp check must precede trip correlation within the sweep (stamp=${stampIdx}, trip=${tripIdx})`);
}

// [C] The breaker must still stamp its own pause/resume updateNode calls.
const stamped = cb.match(/\{ actor: ["']system:circuit-breaker["'] \}/g) || [];
if (stamped.length >= 2) ok(`breaker stamps actor on ${stamped.length} updateNode calls (need >= 2)`);
else fail(`breaker actor stamp found on ${stamped.length} updateNode call(s), need >= 2`);

// [D] storage.updateNode must keep persisting the actor into the audit row
// (ipAddress fallback) — otherwise [A]'s check compares against NULL forever
// and auto-recovery silently never resumes anything.
if (/ipAddress: context\?\.ipAddress \?\? context\?\.actor \?\? null/.test(st)) {
  ok("storage.updateNode persists context.actor into audit_log.ipAddress");
} else {
  fail("storage.updateNode no longer persists actor into audit_log.ipAddress — recovery stamp check would never match");
}

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
