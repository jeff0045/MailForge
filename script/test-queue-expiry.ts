import { isWithinSweepWindow } from "../server/services/queue-expiry-sweeper";

let pass = 0;
let fail = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    pass++;
    console.log(`  PASS: ${msg}`);
  } else {
    fail++;
    console.error(`  FAIL: ${msg}`);
  }
}

function utc(h: number, m: number): Date {
  const d = new Date("2026-05-07T00:00:00Z");
  d.setUTCHours(h, m, 0, 0);
  return d;
}

console.log("\n=== isWithinSweepWindow ===");
assert(isWithinSweepWindow(utc(23, 30), "23:30") === true,  "exactly at cutoff");
assert(isWithinSweepWindow(utc(23, 45), "23:30") === true,  "15min after cutoff");
assert(isWithinSweepWindow(utc(0, 0),   "23:30") === true,  "30min after cutoff (wraps)");
assert(isWithinSweepWindow(utc(23, 29), "23:30") === false, "1min before cutoff");
assert(isWithinSweepWindow(utc(22, 0),  "23:30") === false, "90min before cutoff");
assert(isWithinSweepWindow(utc(0, 1),   "23:30") === false, "31min after cutoff (just outside)");
assert(isWithinSweepWindow(utc(12, 0),  "23:30") === false, "noon — far from cutoff");
assert(isWithinSweepWindow(utc(0, 30),  "00:00") === true,  "30min after midnight cutoff");
assert(isWithinSweepWindow(utc(23, 59), "00:00") === false, "1min before midnight cutoff");
assert(isWithinSweepWindow(utc(4, 30),  "04:30") === true,  "ET-day boundary cutoff");

console.log("\n=== invalid cutoff handling ===");
let threw = false;
try { isWithinSweepWindow(utc(12, 0), "25:00"); } catch { threw = true; }
assert(threw, "rejects HH > 23");
threw = false;
try { isWithinSweepWindow(utc(12, 0), "12:60"); } catch { threw = true; }
assert(threw, "rejects MM > 59");
threw = false;
try { isWithinSweepWindow(utc(12, 0), "noon"); } catch { threw = true; }
assert(threw, "rejects non-numeric");

console.log(`\nResults: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
