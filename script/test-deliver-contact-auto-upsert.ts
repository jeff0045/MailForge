/**
 * Brain fix request 2026-07-01 regression — Bug 1: /api/v1/deliver returned a
 * generic 500 {"error":"Delivery failed"} when the contactId in the payload
 * did not exist yet (Brain→MailForge contact sync lag on brand-new signups).
 * Bursts of these 500s tripped Brain's provider circuit breaker (15 failures
 * → total stop), blocking thousands of good emails/day and producing a
 * whole-day zero-delivery outage on 2026-06-25.
 *
 * The fix: suppression-guarded auto-upsert in server/utils/deliver-contact-
 * resolution.ts, wired into BOTH /api/v1/deliver and /api/v1/deliver/batch,
 * plus a defensive catch-mapping of the storage orphan-row guard to 409
 * contact_not_synced (never a 5xx).
 *
 * This test locks the fix in two layers:
 *   [A] Pure-unit: decideContactResolution policy — suppression rejects
 *       BEFORE create (GDPR/CAN-SPAM: an unsubscribed address must never be
 *       resurrected as a fresh contact), unsendable statuses reject, existing
 *       contacts remap, only genuinely-new clean addresses create.
 *   [B] Static-grep: routes.ts actually calls resolveDeliverContact in both
 *       endpoints BEFORE createQueueItem, enqueues with the RESOLVED id (not
 *       the raw payload id), and the outer catches map the orphan error via
 *       isOrphanContactQueueError to 409 — so no future edit can quietly
 *       reintroduce the 500 path.
 *
 * Pure unit + static grep — no DB required.
 */
import { readFileSync } from "fs";
import {
  decideContactResolution,
  UNSENDABLE_CONTACT_STATUSES,
  UNSENDABLE_MARKETING_STATUSES,
  isOrphanContactQueueError,
} from "../server/utils/deliver-contact-resolution";

let failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) console.log(`  OK:   ${msg}`);
  else { console.log(`  FAIL: ${msg}`); failed++; }
}

console.log("[test-deliver-contact-auto-upsert]");

// ───────────────────────────────────────────────────────────────────────────
console.log("[A] decideContactResolution policy (pure unit)");

// A1: contact exists by id → use as-is, untouched behavior.
{
  const d = decideContactResolution({
    requestedContactId: 42,
    contactById: { id: 42 },
    suppressionHit: undefined,
    contactByEmail: undefined,
  });
  assert(d.action === "use_existing" && d.contactId === 42 && d.remapped === false,
    "existing contactId → use_existing, not remapped");
}

// A2: SUPPRESSION WINS over everything when contactId is unknown — even if an
// active contact row exists for the email. Never create, never remap.
{
  const d = decideContactResolution({
    requestedContactId: 99,
    contactById: undefined,
    suppressionHit: { reason: "unsubscribed" },
    contactByEmail: { id: 7, status: "active", marketingStatus: "Active" },
  });
  assert(d.action === "reject_suppressed",
    "suppression hit → reject_suppressed EVEN when an active contact exists for the email");
}

// A3: unknown id + clean email + existing sendable contact → remap.
{
  const d = decideContactResolution({
    requestedContactId: 99,
    contactById: undefined,
    suppressionHit: undefined,
    contactByEmail: { id: 7, status: "active", marketingStatus: "Active" },
  });
  assert(d.action === "use_existing" && d.contactId === 7 && d.remapped === true,
    "unknown id, existing sendable contact by email → remap to existing id");
}

// A4: every unsendable contact status rejects (no resurrection path).
for (const status of ["unsubscribed", "blacklisted", "complained", "bounced"]) {
  const d = decideContactResolution({
    requestedContactId: 99,
    contactById: undefined,
    suppressionHit: undefined,
    contactByEmail: { id: 7, status, marketingStatus: "Active" },
  });
  assert(d.action === "reject_unsendable", `existing contact status='${status}' → reject_unsendable`);
  assert(UNSENDABLE_CONTACT_STATUSES.has(status), `'${status}' is in UNSENDABLE_CONTACT_STATUSES`);
}

// A5: marketing_status Blocked/Unsubscribed rejects even with status='active'.
for (const ms of ["Blocked", "Unsubscribed"]) {
  const d = decideContactResolution({
    requestedContactId: 99,
    contactById: undefined,
    suppressionHit: undefined,
    contactByEmail: { id: 7, status: "active", marketingStatus: ms },
  });
  assert(d.action === "reject_unsendable", `marketingStatus='${ms}' → reject_unsendable despite status='active'`);
  assert(UNSENDABLE_MARKETING_STATUSES.has(ms), `'${ms}' is in UNSENDABLE_MARKETING_STATUSES`);
}

// A6: genuinely new (no id match, no suppression, no email match) → create.
{
  const d = decideContactResolution({
    requestedContactId: 99,
    contactById: undefined,
    suppressionHit: undefined,
    contactByEmail: undefined,
  });
  assert(d.action === "create", "unknown id, clean + unknown email → create minimal contact");
}

// A7: orphan-error matcher recognizes the exact storage guard message and
// nothing else.
assert(
  isOrphanContactQueueError(new Error("createQueueItem: contact_id=123 does not exist (would have created an orphan send_queue row)")),
  "isOrphanContactQueueError matches the storage orphan-row guard message");
assert(
  !isOrphanContactQueueError(new Error("connection refused")),
  "isOrphanContactQueueError does NOT match unrelated errors");

// ───────────────────────────────────────────────────────────────────────────
console.log("[B] static wiring in deliver-pipeline.ts + routes.ts + storage guard intact");

// Refactor #1 (2026-07-03): the shared per-item pipeline (including the Bug 1
// contact-resolution wiring) moved from duplicated blocks in routes.ts into
// server/api/deliver-pipeline.ts. Both endpoints now call processDeliverItem()
// — so the resolution/stamping invariants are asserted against the pipeline,
// and routes.ts is asserted to actually route BOTH endpoints through it.

const routesSrc = readFileSync("server/routes.ts", "utf8");
const pipelineSrc = readFileSync("server/api/deliver-pipeline.ts", "utf8");
const storageSrc = readFileSync("server/storage.ts", "utf8");
const utilSrc = readFileSync("server/utils/deliver-contact-resolution.ts", "utf8");

// B1: static imports (no dynamic import — hot path).
assert(
  /import \{ resolveDeliverContact, isOrphanContactQueueError \} from "\.\.\/utils\/deliver-contact-resolution"/.test(pipelineSrc),
  "deliver-pipeline.ts statically imports resolveDeliverContact + isOrphanContactQueueError");
assert(
  /import \{[^}]*processDeliverItem[^}]*\} from "\.\/api\/deliver-pipeline"/.test(routesSrc),
  "routes.ts statically imports processDeliverItem from the shared pipeline");

// B2: the pipeline is the SINGLE resolution call site, and BOTH endpoints
// invoke the pipeline (single + batch).
const resolveCalls = pipelineSrc.match(/await resolveDeliverContact\(storage, \{/g) || [];
assert(resolveCalls.length === 1,
  `resolveDeliverContact has exactly ONE shared call site in deliver-pipeline.ts (found ${resolveCalls.length})`);
const pipelineInvocations = routesSrc.match(/await processDeliverItem\(\{/g) || [];
assert(pipelineInvocations.length >= 2,
  `routes.ts invokes processDeliverItem in both /deliver and /deliver/batch (found ${pipelineInvocations.length} call sites)`);

// B3: the enqueue uses the RESOLVED id, never the raw payload id.
assert(!/contactId: payload\.contactId,\s*\n\s*status: "queued",\s*\n\s*priority,\s*\n\s*source: "brain_api"/.test(pipelineSrc),
  "pipeline does not enqueue with raw payload.contactId");
assert(/contactId: resolvedContactId,/.test(pipelineSrc),
  "pipeline enqueues with resolvedContactId");

// B4: orphan error maps to 409 contact_not_synced, never 500 — pipeline maps
// it around createQueueItem, and BOTH route catch blocks keep a backstop.
assert(/isOrphanContactQueueError\(err\)[\s\S]{0,120}orphan_race/.test(pipelineSrc),
  "pipeline maps the orphan-row guard to the orphan_race outcome");
assert(/isOrphanContactQueueError\(error\)/.test(routesSrc),
  "single /deliver outer catch consults isOrphanContactQueueError (backstop)");
assert(/status\(409\)[\s\S]{0,400}contact_not_synced/.test(routesSrc),
  "orphan outcome/backstop maps to 409 contact_not_synced");
assert(/isOrphanContactQueueError\(itemError\)/.test(routesSrc),
  "batch per-item catch consults isOrphanContactQueueError (backstop)");

// B5: the storage-layer orphan guard itself must stay — it is the defence in
// depth that the 409 mapping depends on. If someone deletes it, orphan rows
// return AND the catch-mapping stops matching.
assert(/does not exist \(would have created an orphan send_queue row\)/.test(storageSrc),
  "storage.createQueueItem orphan-row guard message is intact");

// B6: the util checks suppression BEFORE createContact — order is the GDPR
// guarantee. getSuppression must appear before createContact in the resolve
// orchestration, and the pure policy must return reject_suppressed before
// any create branch.
const resolveBody = utilSrc.slice(utilSrc.indexOf("export async function resolveDeliverContact"));
const supIdx = resolveBody.indexOf("getSuppression");
const createIdx = resolveBody.indexOf("createContact");
assert(supIdx > -1 && createIdx > -1 && supIdx < createIdx,
  "resolveDeliverContact reads suppression BEFORE createContact");
assert(/sourceFile: "brain_auto"/.test(utilSrc),
  "auto-created contacts are stamped sourceFile='brain_auto' (traceability)");
assert(/23505/.test(utilSrc),
  "concurrent-create race (23505 unique violation) is handled");

// B7: 202 response exposes the resolved contactId so Brain can reconcile ids.
assert(/contactAutoCreated: outcome\.contactAutoCreated/.test(routesSrc),
  "202 response reports contactAutoCreated for Brain-side reconciliation");
assert(/contactAutoCreated: resolution\.created === true/.test(pipelineSrc),
  "queued outcome carries contactAutoCreated from the resolution");

// B8: the persisted brainPayload must carry the RESOLVED contact id — not
// Brain's original one — so downstream consumers (worker compliance gates,
// callbacks, admin UI) never key off a stale/unknown id. One shared stamping
// site in the pipeline now covers BOTH endpoints.
assert(/brainPayload: \{ \.\.\.payload, contactId: resolvedContactId(,| \})/.test(pipelineSrc),
  "pipeline stamps resolvedContactId into the persisted brainPayload (shared by single + batch)");

// B9: worker compliance gates (engagement sunset + brand unsubscribe) must use
// the authoritative queue-row contact id, never raw brainPayload.contactId —
// rows enqueued before the stamping fix can still carry Brain's stale id,
// which would silently bypass unsubscribe enforcement (GDPR/CAN-SPAM).
const workerSrc = readFileSync("server/services/brain-queue-worker.ts", "utf8");
assert(/const complianceContactId = item\.contactId \?\? payload\.contactId/.test(workerSrc),
  "worker derives complianceContactId from item.contactId (authoritative)");
assert(/checkEngagementSunset\(complianceContactId,/.test(workerSrc),
  "engagement sunset gate uses complianceContactId");
assert(/isContactUnsubscribedFromBrand\(complianceContactId,/.test(workerSrc),
  "brand unsubscribe gate uses complianceContactId");
assert(!/isContactUnsubscribedFromBrand\(payload\.contactId/.test(workerSrc),
  "brand unsubscribe gate no longer keys off raw payload.contactId");

// ───────────────────────────────────────────────────────────────────────────
if (failed > 0) {
  console.error(`\n${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nAll assertions passed.");
