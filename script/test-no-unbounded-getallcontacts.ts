/**
 * Regression: suppression export streams in bounded pages (audit W2, 2026-06-22).
 *
 * /api/suppression/export used to call getSuppressions() (whole table into memory)
 * and then build one giant CSV string via Array.join before res.send — a double
 * full-table buffer that risked OOM as the suppression list grows unbounded
 * (every bounce/complaint/unsub appends a row forever). The fix streams the CSV
 * with res.write over keyset-paged reads (getSuppressionsPaged), bounding memory
 * to one page at a time.
 *
 * Locks the invariants:
 *   [A] the export route uses getSuppressionsPaged() + res.write/res.end and does
 *       NOT call the unbounded getSuppressions() nor buffer with res.send.
 *   [B] storage exposes getSuppressionsPaged (keyset pagination by email).
 *
 * Pure unit test: no DB, source-grep only. Exit 0/1.
 */
import { readFileSync } from "fs";
import { join } from "path";

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  FAIL: ${msg}`); failed++; }
  else { console.log(`  ok   ${msg}`); }
}
const routes = readFileSync(join(process.cwd(), "server/routes.ts"), "utf8");
const storage = readFileSync(join(process.cwd(), "server/storage.ts"), "utf8");

// Isolate the export route body.
const start = routes.indexOf('app.get("/api/suppression/export"');
const region = routes.slice(start, routes.indexOf("app.", start + 50));
assert(start > -1, "found /api/suppression/export route");

console.log("[A] export streams paged, no full-table buffer");
assert(/getSuppressionsPaged\(/.test(region), "export uses getSuppressionsPaged()");
assert(/res\.write\(/.test(region) && /res\.end\(/.test(region), "export streams via res.write + res.end");
assert(!/getSuppressions\(\)/.test(region), "export does NOT call unbounded getSuppressions()");
assert(!/res\.send\(/.test(region), "export does NOT buffer the whole CSV into res.send");

console.log("[B] storage keyset-paged accessor exists");
assert(
  /async getSuppressionsPaged\(\s*limit:\s*number,\s*afterEmail:\s*string\s*\|\s*null\s*\)/.test(storage),
  "getSuppressionsPaged(limit, afterEmail) implemented",
);
assert(
  /gt\(suppression\.email,\s*afterEmail\)/.test(storage),
  "pagination is keyset by email (gt), not LIMIT/OFFSET re-scan",
);

if (failed > 0) {
  console.error(`\nNO-UNBOUNDED-GETALLCONTACTS GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nno-unbounded-getallcontacts: all assertions passed");
