/**
 * Regression: warmup ramp slope stays gentle (audit W6, 2026-06-22).
 *
 * Modern bulk-sender guidelines (Google/Yahoo/Microsoft 2026) require a gradual
 * volume ramp — a sudden jump (e.g. reverting to a doubling schedule) tanks
 * reputation and gets the IP/domain throttled or blocked. The WARMUP_SCHEDULE in
 * warmup-scheduler.ts encodes the sanctioned curve. This guard parses the schedule
 * and locks its shape so a careless edit can't reintroduce an aggressive ramp.
 *
 * Invariants:
 *   [A] schedule starts small (day 1 limit <= 25).
 *   [B] strictly monotonic increasing by day.
 *   [C] no day-over-day jump exceeds 1.5x the previous day (no doubling).
 *
 * Pure unit test: no DB, source-parse only. Exit 0/1.
 */
import { readFileSync } from "fs";
import { join } from "path";

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  FAIL: ${msg}`); failed++; }
  else { console.log(`  ok   ${msg}`); }
}
const src = readFileSync(join(process.cwd(), "server/services/warmup-scheduler.ts"), "utf8");

// Extract the WARMUP_SCHEDULE array body.
const startMarker = "const WARMUP_SCHEDULE";
const startIdx = src.indexOf(startMarker);
assert(startIdx > -1, "WARMUP_SCHEDULE constant found");
const arrOpen = src.indexOf("[", startIdx);
const arrClose = src.indexOf("];", arrOpen);
const body = src.slice(arrOpen, arrClose);

// Parse { day: N, limit: M, ... } entries in declaration order.
const entries: Array<{ day: number; limit: number }> = [];
const re = /\{\s*day:\s*(\d+)\s*,\s*limit:\s*(\d+)/g;
let m: RegExpExecArray | null;
while ((m = re.exec(body)) !== null) {
  entries.push({ day: Number(m[1]), limit: Number(m[2]) });
}
assert(entries.length >= 30, `parsed a full schedule (${entries.length} days, expected >= 30)`);

console.log("[A] schedule starts small");
assert(entries.length > 0 && entries[0].day === 1 && entries[0].limit <= 25, `day 1 limit is gentle (<=25), got ${entries[0]?.limit}`);

console.log("[B] strictly monotonic increasing");
let monotonic = true;
for (let i = 1; i < entries.length; i++) {
  if (entries[i].day !== entries[i - 1].day + 1) { monotonic = false; assert(false, `days are contiguous at index ${i} (got ${entries[i].day} after ${entries[i - 1].day})`); break; }
  if (entries[i].limit <= entries[i - 1].limit) { monotonic = false; assert(false, `limit increases at day ${entries[i].day} (${entries[i - 1].limit} -> ${entries[i].limit})`); break; }
}
if (monotonic) assert(true, "every day increases and is contiguous");

console.log("[C] no day-over-day jump exceeds 1.5x (no doubling)");
let maxRatio = 0;
let worstDay = 0;
for (let i = 1; i < entries.length; i++) {
  const ratio = entries[i].limit / entries[i - 1].limit;
  if (ratio > maxRatio) { maxRatio = ratio; worstDay = entries[i].day; }
}
assert(maxRatio <= 1.5, `max day-over-day ratio ${maxRatio.toFixed(3)} at day ${worstDay} must be <= 1.5`);

if (failed > 0) {
  console.error(`\nWARMUP-RAMP-SLOPE-BOUNDED GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log(`\nwarmup-ramp-slope-bounded: all assertions passed (max ramp ${maxRatio.toFixed(3)}x/day over ${entries.length} days)`);
