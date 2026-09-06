/**
 * Regression: hot-path DB indexes (audit 2026-06-22).
 *
 * Analytics / delivery-rate joins and brand-scoped segmentation scans were doing
 * sequential scans on the two largest tables (events, contacts). This locks the
 * index definitions into shared/schema.ts so a future schema edit can't silently
 * drop them (which would tank query latency under load and threaten the 99.9%
 * reliability target).
 *
 * NOTE: these are DEFINITIONS. On the large prod tables the indexes must be
 * created CONCURRENTLY in a maintenance window (a plain db:push CREATE INDEX takes
 * a write lock) — see the schema comments + docs/operations.md.
 *
 * Pure unit test: no DB, source-grep only. Exit 0/1.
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
const schema = readFileSync(join(repoRoot, "shared/schema.ts"), "utf8");

console.log("[A] events hot-path indexes");
assert(
  /index\("idx_events_send_queue_id"\)\.on\(t\.sendQueueId\)/.test(schema),
  "events(send_queue_id) index — delivery-rate LEFT JOIN",
);
assert(
  /index\("idx_events_contact_type"\)\.on\(t\.contactId,\s*t\.eventType\)/.test(schema),
  "events(contact_id, event_type) index — per-contact engagement",
);
assert(
  /index\("idx_events_campaign_type"\)\.on\(t\.campaignId,\s*t\.eventType\)/.test(schema),
  "events(campaign_id, event_type) index — campaign rollups",
);
assert(
  /index\("idx_events_timestamp"\)\.on\(t\.timestamp\)/.test(schema),
  "events(timestamp) index — time-window queries",
);

console.log("[B] contacts hot-path indexes");
assert(
  /index\("idx_contacts_brand_id"\)\.on\(t\.brandId\)/.test(schema),
  "contacts(brand_id) index — brand-scoped scans",
);
assert(
  /index\("idx_contacts_brand_status"\)\.on\(t\.brandId,\s*t\.status\)/.test(schema),
  "contacts(brand_id, status) index — active-contact segmentation",
);
assert(
  /index\("idx_contacts_financial_segment"\)\.on\(t\.financialSegment\)/.test(schema),
  "contacts(financial_segment) index — VIP/Depositor targeting",
);

if (failed > 0) {
  console.error(`\nHOT-PATH INDEXES GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nhot-path-indexes: all assertions passed");
