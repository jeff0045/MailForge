/**
 * Regression guard: campaign checkpoint monotonicity (audit 2026-07-11).
 *
 * campaigns.lastProcessedId is a RESUME CURSOR. The old updateCampaignCheckpoint
 * was an unconditional UPDATE — a slow/stale writer landing after a faster one
 * moved the cursor BACKWARDS, and the next campaign resume re-enqueued
 * already-processed contacts (duplicate sends — the single worst failure mode
 * for a sending platform's reputation).
 *
 * Locks two invariants:
 *   [A] storage.updateCampaignCheckpoint only advances the cursor forward
 *       (WHERE lastProcessedId IS NULL OR lastProcessedId < new value).
 *   [B] the /api/campaigns/:id/checkpoint endpoint rejects non-integer or
 *       negative lastProcessedId before it reaches the DB layer.
 *
 * Pure source-grep test. Exit 0/1.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-campaign-checkpoint-monotonic]");

const storage = readFileSync(resolve("server/storage.ts"), "utf8");
const routes = readFileSync(resolve("server/routes.ts"), "utf8");

// [A] storage guard — extract the method body.
const mStart = storage.indexOf("async updateCampaignCheckpoint(");
if (mStart === -1) {
  fail("updateCampaignCheckpoint not found in server/storage.ts");
} else {
  const rest = storage.slice(mStart);
  const mEnd = rest.search(/\n  async /);
  const body = mEnd === -1 ? rest.slice(0, 2000) : rest.slice(0, mEnd);

  if (/isNull\(campaigns\.lastProcessedId\)/.test(body)) ok("WHERE allows first write (lastProcessedId IS NULL)");
  else fail("missing isNull(campaigns.lastProcessedId) branch — first checkpoint write would be blocked or guard was removed");

  if (/lt\(campaigns\.lastProcessedId, lastProcessedId\)/.test(body)) ok("WHERE enforces forward-only advance (lt current, new)");
  else fail("missing lt(campaigns.lastProcessedId, lastProcessedId) — cursor can move backwards again");

  if (/eq\(campaigns\.id, id\)/.test(body)) ok("still scoped to the target campaign id");
  else fail("missing eq(campaigns.id, id) scope in WHERE");
}

// [B] endpoint input validation.
const eStart = routes.indexOf('app.post("/api/campaigns/:id/checkpoint"');
if (eStart === -1) {
  fail("checkpoint endpoint not found in server/routes.ts");
} else {
  const body = routes.slice(eStart, eStart + 2500);
  if (/Number\.isInteger\(lastProcessedId\)/.test(body) && /lastProcessedId < 0/.test(body)) {
    ok("endpoint rejects non-integer / negative lastProcessedId");
  } else {
    fail("endpoint no longer validates lastProcessedId as a non-negative integer");
  }
  const guardIdx = body.indexOf("Number.isInteger(lastProcessedId)");
  const callIdx = body.indexOf("storage.updateCampaignCheckpoint(");
  if (guardIdx !== -1 && callIdx !== -1 && guardIdx < callIdx) ok("validation runs before the storage call");
  else fail("validation does not run before storage.updateCampaignCheckpoint");
}

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
