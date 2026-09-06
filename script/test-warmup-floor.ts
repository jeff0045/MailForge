#!/usr/bin/env tsx
/**
 * Regression guard for the warmup-scheduler day-0 floor (T001).
 *
 * Pre-fix: getDailyLimitForDay(0) returned 0 → any domain inserted with
 * warmup_day=0 sat permanently at softDailyLimit=0 → no campaign ever
 * selected it → it never warmed → silent capacity loss.
 *
 * Fix (server/services/warmup-scheduler.ts:172-187): floor day≤0 to the
 * day-1 limit. The actual gentle-start is enforced by the warmup-pipeline
 * cron stepping through day 1 → 2 → 3 → … on its own schedule.
 *
 * Pure-unit: no DB, no network.
 */
import { WarmupScheduler } from "../server/services/warmup-scheduler";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
}

function main() {
  console.log("=== test-warmup-floor ===");
  const ws = new WarmupScheduler();

  const day1 = ws.getDailyLimitForDay(1);
  const day0 = ws.getDailyLimitForDay(0);
  const dayNeg = ws.getDailyLimitForDay(-3);
  const day14 = ws.getDailyLimitForDay(14);
  const dayHuge = ws.getDailyLimitForDay(9999);

  ok("day=1 returns a positive limit", day1 > 0, `got ${day1}`);
  ok("day=0 floors to day-1 limit", day0 === day1, `day0=${day0}, day1=${day1}`);
  ok("day=-3 floors to day-1 limit", dayNeg === day1, `dayNeg=${dayNeg}, day1=${day1}`);
  ok("day=14 returns a non-zero limit", day14 > 0, `got ${day14}`);
  ok("day above schedule returns highest tier", dayHuge > day14, `dayHuge=${dayHuge}`);

  // Phase mapping for day 0 should still be "not_started" — the floor
  // only fixes the LIMIT calculation, not the semantic phase.
  const phase0 = ws.getPhaseForDay(0);
  ok("day=0 phase remains 'not_started'", phase0 === "not_started", `got ${phase0}`);

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail > 0) process.exit(1);
}

main();
