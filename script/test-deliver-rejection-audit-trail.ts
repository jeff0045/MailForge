/**
 * Regression guard: Brain /deliver rejection audit trail (2026-07-05).
 *
 * Bug: content_filtered + consistency_rejected rejections left only a pm2 log
 * line. Operators could not answer "why did this Brain email never send?" from
 * the DB — there was no queryable record.
 *
 * Fix: both rejection paths now persist a MASKED row to audit_log via a
 * best-effort helper (an audit write must never turn a clean reject into a 5xx
 * to Brain, and must not leak raw recipient PII into audit_log, which the GDPR
 * purge does not clean).
 *
 * This static guard locks: both paths write, the write targets auditLog, it is
 * wrapped in try/catch, and the recipient is masked.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-deliver-rejection-audit-trail]");

const src = readFileSync(resolve("server/api/deliver-pipeline.ts"), "utf8");

if (!/auditDeliverRejection\("content_filtered"/.test(src)) fail("content_filtered path does not write an audit row");
else ok("content_filtered writes an audit row");

if (!/auditDeliverRejection\("consistency_rejected"/.test(src)) fail("consistency_rejected path does not write an audit row");
else ok("consistency_rejected writes an audit row");

if (!/db\.insert\(auditLog\)/.test(src)) fail("audit helper no longer inserts into auditLog");
else ok("audit helper inserts into auditLog");

if (!/async function auditDeliverRejection[\s\S]*?try\s*\{[\s\S]*?\}\s*catch/.test(src)) fail("audit helper is not best-effort (missing try/catch) — could 5xx Brain");
else ok("audit write is best-effort (try/catch)");

if (!/maskAuditEmail\(recipientEmail\)/.test(src)) fail("audit row no longer masks the recipient email");
else ok("audit row masks the recipient email (no raw PII in audit_log)");

// The audit write must NEVER delay the reject response: callers fire-and-forget
// (void), and the helper is internally bounded by a timeout so a stalled DB
// connection cannot pin the write indefinitely.
if (!/void auditDeliverRejection\("content_filtered"/.test(src)) fail("content_filtered audit is awaited (must be fire-and-forget via void)");
else ok("content_filtered audit is fire-and-forget (void)");

if (!/void auditDeliverRejection\("consistency_rejected"/.test(src)) fail("consistency_rejected audit is awaited (must be fire-and-forget via void)");
else ok("consistency_rejected audit is fire-and-forget (void)");

if (!/await auditDeliverRejection/.test(src)) ok("no rejection audit is awaited on the reject path");
else fail("a rejection audit is still awaited on the reject path (can block the response)");

if (!/AUDIT_WRITE_TIMEOUT_MS/.test(src) || !/Promise\.race\(\[writePromise, timeout\]\)/.test(src)) fail("audit write is not bounded by a timeout (stalled DB could pin the write)");
else ok("audit write is bounded by a timeout (Promise.race)");

if (failures > 0) {
  console.error(`\n[test-deliver-rejection-audit-trail] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log("\n[test-deliver-rejection-audit-trail] PASS\n");
