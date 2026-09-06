/**
 * T003 / P2 regression: failure_class taxonomy
 *
 * Locks the four guarantees that justify shipping the failure-class column:
 *
 *  A. `classifyFailure()` correctness over the canonical error-string corpus
 *     pulled DIRECTLY from the 23 status='failed' write sites surveyed in
 *     brain-queue-worker.ts and multi-node-processor.ts. If any classification
 *     drifts, this assertion fires before deploy.
 *
 *  B. storage.updateQueueItem auto-stamps failure_class when a caller writes
 *     status='failed' without an explicit class, AND honors an explicit class
 *     override (so handleCapacityDeferral's 'capacity_expired' stamp wins
 *     even though the error string also matches).
 *
 *  C. The 23 known status='failed' write sites still match the existing error
 *     strings — a static source-text guard. If anyone rewords an error
 *     message (e.g. "Recipient suppressed" → "Suppressed recipient"), the
 *     heuristic will silently fall through to 'failed_transport' and pollute
 *     the SLO; this guard makes that PR fail loudly here instead.
 *
 *  D. The migration SQL contains the same regex set as classifyFailure (no
 *     drift between runtime and backfill).
 *
 * No DB writes from this test (uses temp table + ROLLBACK on the storage
 * test). Safe to run against prod under ALLOW_PROD_DB_FROM_DEV=true.
 */
import { classifyFailure, FAILURE_CLASSES } from "../server/utils/failure-class";
import { readFileSync } from "fs";
import { db } from "../server/db";
import { sql } from "drizzle-orm";

let failures = 0;
const assert = (cond: any, msg: string) => {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    failures++;
  } else {
    console.log(`  ✓ ${msg}`);
  }
};

// ────────────────────────────────────────────────────────────────────────────
// A. classifyFailure correctness — canonical corpus from the 23 write sites
// ────────────────────────────────────────────────────────────────────────────
console.log("\n[A] classifyFailure correctness on canonical error strings:");

const cases: Array<[string, string, ReturnType<typeof classifyFailure>]> = [
  // ── capacity_expired (P1 hard-cap) ──
  ["capacity_expired",  "capacity_expired after 142 defers over 6.0h: No sending domain available", "capacity_expired"],
  ["capacity_expired short form", "capacity_expired", "capacity_expired"],

  // ── policy_blocked (data/payload/internal-policy stops) ──
  ["missing payload",       "Missing brain payload data",                                    "policy_blocked"],
  ["campaign not found",    "Campaign not found",                                            "policy_blocked"],
  ["contact not found",     "Contact not found",                                             "policy_blocked"],
  ["unrendered token",      "UNRENDERED_TEMPLATE_TOKEN: {{firstName}} not resolved",         "policy_blocked"],
  ["invalid payload",       "Invalid payload: brandId missing",                              "policy_blocked"],
  ["content filtered",      "Content filtered by upstream policy",                           "policy_blocked"],
  ["domain not found",      "DOMAIN_NOT_FOUND: no warmed-up domain matches brand",           "policy_blocked"],
  ["promotion shield",      "Skipped: Contact ID 12 - Reason: Blocked Bonus Hunter (promoEligible=false)", "policy_blocked"],

  // ── suppressed (recipient-side terminal) ──
  ["domain suppressed",     "Recipient domain is suppressed",                                "suppressed"],
  ["recipient suppressed",  "Recipient suppressed: globally_suppressed (bounce)",            "suppressed"],
  ["brand unsubscribe",     "Recipient suppressed: brand_unsubscribed (brand 5)",            "suppressed"],
  ["engagement sunset",     "Engagement sunset: 180d_no_engagement",                         "suppressed"],
  ["brand unsub direct",    "Contact unsubscribed from brand 7",                             "suppressed"],
  ["email suppressed mn",   "Email suppressed: Global Suppression List",                     "suppressed"],
  ["domain suppressed mn",  "Domain suppressed: example.com is on domain suppression list",  "suppressed"],
  ["unsub from brand mn",   "Unsubscribed from brand: Contact has opted out of brand ID 3",  "suppressed"],
  ["contact status unsub",  "Contact status: unsubscribed",                                  "suppressed"],
  ["contact status bounced","Contact status: bounced",                                       "suppressed"],
  ["contact status complaint","Contact status: complained",                                  "suppressed"],
  ["mn suppressed cat",     "Suppressed (hard_bounce): 550 mailbox does not exist",          "suppressed"],

  // ── failed_transport (real transport failures: default + hard bounce + max-attempt + all-nodes) ──
  ["hard bounce",           "Hard bounce: 550 5.1.1 user unknown",                           "failed_transport"],
  ["max attempts",          "421 Service temporarily unavailable",                           "failed_transport"],
  ["throttled fallthrough", "Throttled 10 times: No sending domain available",               "failed_transport"],
  ["failed all nodes",      "Failed on all nodes after 3 attempts: connection refused",      "failed_transport"],
  ["generic smtp",          "452 4.2.2 mailbox full",                                        "failed_transport"],
  ["null error",            "",                                                              "failed_transport"],
];

for (const [label, errMsg, expected] of cases) {
  const got = classifyFailure(errMsg);
  assert(got === expected, `${label.padEnd(28)} → ${got}  (expected ${expected})`);
}

// Edge: null + undefined safe
assert(classifyFailure(null) === "failed_transport", "null error → failed_transport (safe default)");
assert(classifyFailure(undefined) === "failed_transport", "undefined error → failed_transport (safe default)");

// Sanity: every advertised class is reachable
const reached = new Set(cases.map(c => c[2]));
for (const c of FAILURE_CLASSES) {
  assert(reached.has(c), `class '${c}' is reachable from the canonical corpus`);
}

// ────────────────────────────────────────────────────────────────────────────
// C. Static source guard — error strings at the 23 write sites must still
//    match the heuristic patterns. If anyone reworded a message and didn't
//    update classifyFailure in the same PR, this fires.
// ────────────────────────────────────────────────────────────────────────────
console.log("\n[C] Static source-text guard on known status='failed' write sites:");

const bqw = readFileSync("server/services/brain-queue-worker.ts", "utf8");
const mnp = readFileSync("server/services/multi-node-processor.ts", "utf8");

const sourceGuards: Array<[string, string, string, ReturnType<typeof classifyFailure>]> = [
  // [file, label, literal-substring, expected-class]
  ["bqw", "missing brain payload",        '"Missing brain payload data"',                          "policy_blocked"],
  ["bqw", "domain suppressed",            '"Recipient domain is suppressed"',                      "suppressed"],
  ["bqw", "engagement sunset prefix",     "`Engagement sunset:",                                   "suppressed"],
  ["bqw", "brand unsubscribed prefix",    "`Contact unsubscribed from brand ${payload.brandId}`",  "suppressed"],
  ["bqw", "campaign not found",           '"Campaign not found"',                                  "policy_blocked"],
  ["bqw", "hard bounce prefix",           "`Hard bounce: ${errorMsg}`",                            "failed_transport"],
  ["mnp", "contact not found",            '"Contact not found"',                                   "policy_blocked"],
  ["mnp", "email suppressed prefix",      "`Email suppressed:",                                    "suppressed"],
  ["mnp", "domain suppressed prefix",     "`Domain suppressed:",                                   "suppressed"],
  ["mnp", "unsub from brand prefix",      "`Unsubscribed from brand:",                             "suppressed"],
  ["mnp", "contact status prefix",        "`Contact status: ${contact.status}`",                   "suppressed"],
  ["mnp", "promotion shield prefix",      "`Skipped: Contact ID ${contact.id} - Reason: Blocked Bonus Hunter", "policy_blocked"],
  ["mnp", "mn suppressed cat prefix",     "`Suppressed (${classification.category}):",             "suppressed"],
  ["mnp", "failed on all nodes prefix",   "`Failed on all nodes after ${attemptedNodes.length} attempts:", "failed_transport"],
];

for (const [file, label, literal, expected] of sourceGuards) {
  const src = file === "bqw" ? bqw : mnp;
  assert(src.includes(literal),
    `[${file}] error-template literal still present: ${label}`);

  // Smoke-classify the template's static prefix to confirm the heuristic
  // still picks the right bucket. We strip ${...} placeholders by injecting
  // a token that satisfies value-bearing regexes (e.g. `contact status:
  // ${contact.status}` needs unsubscribed|bounced|complained to match the
  // suppressed pattern). 'unsubscribed' is the safest sentinel — it
  // satisfies the contact-status regex AND doesn't trigger any unrelated
  // pattern when injected into other templates.
  const probe = literal.replace(/\${[^}]+}/g, "unsubscribed").replace(/[`"]/g, "").trim();
  if (probe.length > 5) {
    const got = classifyFailure(probe);
    assert(got === expected,
      `[${file}] template '${label}' still classifies as ${expected} (got ${got})`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// D. Migration ↔ runtime parity — the SQL CASE in the backfill must mention
//    the same anchor patterns as classifyFailure. Stops the drift where one
//    side changes but the other doesn't.
// ────────────────────────────────────────────────────────────────────────────
console.log("\n[D] Migration backfill ↔ runtime heuristic parity:");

const migration = readFileSync("drizzle/migrations/manual_failure_class_20260519.sql", "utf8");
const requiredAnchors = [
  "capacity_expired",
  "missing brain payload",
  "campaign not found",
  "contact not found",
  "invalid payload",
  "unrendered[_ ]template[_ ]token",
  "content filtered",
  "domain[_ ]not[_ ]found",
  "promotion[ -]?shield|bonus[ -]?hunter|blocked bonus",
  "recipient (domain )?(is )?suppressed",
  "globally_suppressed|brand_unsubscribed",
  "email suppressed",
  "domain suppressed",
  "unsubscribed from brand",
  "engagement[_ ]sunset",
  "contact status: (unsubscribed|bounced|complained)",
];
for (const anchor of requiredAnchors) {
  assert(migration.includes(anchor),
    `migration contains anchor pattern: ${anchor}`);
}

// ────────────────────────────────────────────────────────────────────────────
// B. storage.updateQueueItem behavior (DB round-trip in a temp table)
// ────────────────────────────────────────────────────────────────────────────
console.log("\n[B] storage.updateQueueItem auto-stamp + explicit-override:");
(async () => {
  // Use a temp-table-shadowed transaction so we don't touch real send_queue.
  // We import storage AFTER the type-only checks because importing pulls in
  // the whole DB wiring.
  const { storage } = await import("../server/storage");
  await db.execute(sql`BEGIN`);
  try {
    // Shadow send_queue with a temp table that has the same shape — every
    // INSERT/UPDATE from storage during this txn hits the temp, not real.
    await db.execute(sql`
      CREATE TEMP TABLE send_queue (LIKE public.send_queue INCLUDING ALL) ON COMMIT DROP
    `);
    // Temp table inherits prod NOT NULL constraints on campaign_id/contact_id
    // from `INCLUDING ALL`. We're not exercising FK behavior here (the temp
    // table also won't inherit FKs, so we can't insert real refs anyway), so
    // drop the NOT NULL to let stand-in rows through.
    await db.execute(sql`ALTER TABLE send_queue ALTER COLUMN campaign_id DROP NOT NULL`);
    await db.execute(sql`ALTER TABLE send_queue ALTER COLUMN contact_id DROP NOT NULL`);
    // Stand-in row.
    await db.execute(sql`
      INSERT INTO send_queue (id, status, error, created_at)
      VALUES (999000001, 'queued', NULL, NOW())
    `);

    // Auto-stamp on status='failed' without explicit class.
    await storage.updateQueueItem(999000001, {
      status: "failed" as any,
      error: "Recipient suppressed: globally_suppressed (bounce)",
    });
    const r1 = await db.execute(sql`SELECT failure_class FROM send_queue WHERE id = 999000001`);
    const fc1 = (r1.rows[0] as any)?.failure_class;
    assert(fc1 === "suppressed",
      `auto-stamp: 'Recipient suppressed' → suppressed (got ${fc1})`);

    // Explicit-override beats heuristic (capacity_expired path).
    await db.execute(sql`INSERT INTO send_queue (id, status, error, created_at) VALUES (999000002, 'queued', NULL, NOW())`);
    await storage.updateQueueItem(999000002, {
      status: "failed" as any,
      error: "No sending domain available",  // heuristic would say 'failed_transport'
      failureClass: "capacity_expired" as any,
    });
    const r2 = await db.execute(sql`SELECT failure_class FROM send_queue WHERE id = 999000002`);
    const fc2 = (r2.rows[0] as any)?.failure_class;
    assert(fc2 === "capacity_expired",
      `explicit override: failureClass='capacity_expired' wins (got ${fc2})`);

    // Default failed_transport for unrecognized strings.
    await db.execute(sql`INSERT INTO send_queue (id, status, error, created_at) VALUES (999000003, 'queued', NULL, NOW())`);
    await storage.updateQueueItem(999000003, {
      status: "failed" as any,
      error: "421 SMTP transient: try later",
    });
    const r3 = await db.execute(sql`SELECT failure_class FROM send_queue WHERE id = 999000003`);
    const fc3 = (r3.rows[0] as any)?.failure_class;
    assert(fc3 === "failed_transport",
      `default: unknown error → failed_transport (got ${fc3})`);

    // No-op on non-failed status — failure_class stays NULL.
    await db.execute(sql`INSERT INTO send_queue (id, status, error, created_at) VALUES (999000004, 'queued', NULL, NOW())`);
    await storage.updateQueueItem(999000004, {
      status: "processing" as any,
    });
    const r4 = await db.execute(sql`SELECT failure_class FROM send_queue WHERE id = 999000004`);
    const fc4 = (r4.rows[0] as any)?.failure_class;
    assert(fc4 === null || fc4 === undefined,
      `no-op: non-failed transition leaves failure_class NULL (got ${fc4})`);
  } finally {
    await db.execute(sql`ROLLBACK`);
  }

  console.log(`\n${failures === 0 ? "✓ ALL ASSERTIONS PASSED" : `✗ ${failures} ASSERTION(S) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => {
  console.error("FATAL:", e);
  process.exit(2);
});
