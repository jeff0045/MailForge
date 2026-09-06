/**
 * Regression (audit 2026-06-10): POST /api/campaigns/:id/send must not load
 * the entire contacts table into memory.
 *
 * The handler previously called storage.getAllContacts() (~263k rows) then
 * filtered client-side — a real OOM / slow-query risk on the 1GB PM2 instance.
 * The fix streams contacts in bounded pages via storage.getContacts({ limit,
 * offset }) and re-checks campaign sendability per page. This guards the send
 * handler against regressing back to a full-table load.
 *
 * Pure static test: no DB. Exits 0 on pass, 1 on any failure.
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

const src = readFileSync(join(repoRoot, "server/routes.ts"), "utf8");

// Isolate the /api/campaigns/:id/send handler body.
const startIdx = src.indexOf('app.post("/api/campaigns/:id/send"');
assert(startIdx !== -1, "found the /api/campaigns/:id/send handler");
const handler = startIdx === -1 ? "" : src.slice(startIdx, startIdx + 4500);

console.log("[A] send handler does not load the full contacts table");
assert(
  !/getAllContacts\s*\(/.test(handler),
  "handler does NOT call storage.getAllContacts()",
);

console.log("[B] send handler streams contacts in bounded pages");
assert(
  /storage\.getContacts\(\s*\{\s*limit:[^}]*offset/.test(handler),
  "handler calls storage.getContacts({ limit, offset }) for paging",
);
assert(
  /CONTACT_PAGE_SIZE/.test(handler),
  "handler uses a bounded page size constant",
);

console.log("[C] send handler re-checks campaign sendability per page");
assert(
  /NON_SENDABLE_CAMPAIGN_STATES\.has/.test(handler) &&
    /getCampaign\(\s*id\s*\)/.test(handler),
  "handler re-fetches campaign + re-checks NON_SENDABLE_CAMPAIGN_STATES inside the loop",
);

console.log("[D] a pause mid-fan-out is preserved (status not flipped back to sending)");
// The pre-fix bug: after the paging loop the handler unconditionally ran
// updateCampaign(id, { status: "sending" }), silently overriding an operator
// pause that landed during fan-out. The fix tracks a `halted` flag AND flips
// to "sending" via an atomic CAS that no-ops if the status changed.
assert(
  /halted\s*=\s*true/.test(handler),
  "handler records a halt flag when a page-check finds the campaign non-sendable",
);
// The flip to "sending" must go through the atomic CAS helper, not an
// unconditional updateCampaign({ status: "sending" }).
assert(
  /tryClaimCampaignForSending\s*\(/.test(handler),
  "handler flips to sending via the atomic tryClaimCampaignForSending CAS",
);
assert(
  !/updateCampaign\([^)]*status:\s*["']sending["']/.test(handler),
  "handler does NOT unconditionally updateCampaign({ status: 'sending' })",
);
// CAS must be gated by the halt/final-state guard that precedes it.
const flipIdx = handler.indexOf("tryClaimCampaignForSending");
const haltGuardIdx = handler.search(/if\s*\(\s*halted\b/);
assert(
  flipIdx !== -1 && haltGuardIdx !== -1 && haltGuardIdx < flipIdx,
  "the CAS flip is gated by a halt/final-state guard that precedes it",
);

if (failed === 0) {
  console.log("\nPASS: campaign send streams contacts; no full-table load.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
