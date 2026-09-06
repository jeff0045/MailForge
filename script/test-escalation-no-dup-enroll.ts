/**
 * Regression: no duplicate active escalation enrollment (audit W3, 2026-06-22).
 *
 * escalation-engine enrolls via a get-then-create (getActiveEscalationLifecycle
 * then createEscalationLifecycle). That pattern can enroll a contact twice under
 * concurrent ticks / boot+interval double-runs → duplicate escalation emails. The
 * fix enforces at most one active lifecycle per (contact, type) at the DB level
 * (partial unique index) and makes createEscalationLifecycle idempotent via
 * ON CONFLICT DO NOTHING + re-fetch.
 *
 * Locks the invariants:
 *   [A] schema defines the partial unique index on (contactId, lifecycleType)
 *       WHERE status='active'.
 *   [B] createEscalationLifecycle uses onConflictDoNothing targeting that
 *       index and re-fetches the active lifecycle on conflict (never returns
 *       undefined to callers).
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
const schema = readFileSync(join(process.cwd(), "shared/schema.ts"), "utf8");
const storage = readFileSync(join(process.cwd(), "server/storage.ts"), "utf8");

console.log("[A] partial unique index on active lifecycle per contact+type");
assert(
  /uniqueIndex\("uq_escalation_active_contact_type"\)[\s\S]{0,120}\.on\(t\.contactId,\s*t\.lifecycleType\)/.test(schema),
  "uniqueIndex(uq_escalation_active_contact_type) on (contactId, lifecycleType)",
);
assert(
  /uq_escalation_active_contact_type[\s\S]{0,200}\.where\(sql`status = 'active'`\)/.test(schema),
  "index is partial: WHERE status = 'active'",
);

console.log("[B] idempotent create: ON CONFLICT DO NOTHING + re-fetch");
const fn = storage.slice(storage.indexOf("async createEscalationLifecycle"), storage.indexOf("async updateEscalationLifecycle"));
assert(/onConflictDoNothing\(/.test(fn), "createEscalationLifecycle uses onConflictDoNothing");
assert(
  /target:\s*\[escalationLifecycles\.contactId,\s*escalationLifecycles\.lifecycleType\]/.test(fn),
  "conflict target matches the (contactId, lifecycleType) index",
);
assert(/where:\s*sql`status = 'active'`/.test(fn), "conflict scoped to the active partial index");
assert(/getActiveEscalationLifecycle\(/.test(fn), "re-fetches the active lifecycle on conflict");

if (failed > 0) {
  console.error(`\nESCALATION-NO-DUP-ENROLL GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nescalation-no-dup-enroll: all assertions passed");
