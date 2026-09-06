#!/usr/bin/env tsx
/**
 * Regression guard for the engagement_score fixes (2026-07-04).
 *
 * Two silent-reversion risks are locked here:
 *
 *  [A] ATTRIBUTION — opened/clicked events are stored with a NULL
 *      sending_domain_id (only sent/delivered get it stamped at send). The
 *      pre-fix query `WHERE sending_domain_id = domainId` therefore counted
 *      ZERO opens/clicks for EVERY domain, permanently starving
 *      engagement_score. calculateDomainMetrics MUST resolve the domain via
 *      the owning send_queue row: LEFT JOIN send_queue + COALESCE. If someone
 *      reverts to the bare column filter, opens vanish again silently.
 *
 *  [B] ACTIVE-DOMAIN REFRESH — engagement_score was only persisted for
 *      WARMING domains, so active domains froze at stale 0.00/100.00 and
 *      routing (penalizes <50, boosts >=90) drained healthy senders. The
 *      refresh MUST (1) exist, (2) update engagementScore ONLY (never a daily
 *      limit), and (3) be GATED behind ENGAGEMENT_REFRESH_ACTIVE default-OFF
 *      so it is a deliberate operator opt-in (zero behavior change until set).
 *
 * Pure-unit: source-grep only, no DB, no network. Exit 0 pass / 1 fail.
 */
import { readFileSync } from "fs";
import { join } from "path";

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  FAIL: ${msg}`); failed++; }
  else { console.log(`  ok   ${msg}`); }
}
const src = readFileSync(join(process.cwd(), "server/services/warmup-scheduler.ts"), "utf8");

console.log("[A] attribution via send_queue join");
assert(/LEFT JOIN send_queue\s+sq\s+ON\s+sq\.id\s*=\s*e\.send_queue_id/.test(src),
  "calculateDomainMetrics LEFT JOINs send_queue on send_queue_id");
assert(/COALESCE\(\s*e\.sending_domain_id\s*,\s*sq\.sending_domain_id\s*\)\s*=\s*\$\{domainId\}/.test(src),
  "domain resolved via COALESCE(events.sending_domain_id, send_queue.sending_domain_id)");
assert(!/FROM events\s+WHERE sending_domain_id = \$\{domainId\}/.test(src),
  "does NOT use the bare `FROM events WHERE sending_domain_id = domainId` (the starving filter)");

console.log("[B] active-domain engagement refresh, gated OFF by default");
assert(/async\s+refreshActiveDomainEngagement\s*\(/.test(src),
  "refreshActiveDomainEngagement() exists");
assert(/warmupStatus === "active" \|\| d\.warmupStatus === "ready"/.test(src),
  "refresh targets active/ready domains");
assert(/process\.env\.ENGAGEMENT_REFRESH_ACTIVE === "true"/.test(src),
  "refresh call is gated behind ENGAGEMENT_REFRESH_ACTIVE === 'true' (default OFF)");
// The refresh body must persist engagementScore but must NOT mutate limits.
const refreshBody = src.slice(src.indexOf("async refreshActiveDomainEngagement"),
  src.indexOf("async refreshActiveDomainEngagement") + 700);
assert(/updateDomain\(domain\.id,\s*\{\s*engagementScore:/.test(refreshBody),
  "refresh persists engagementScore");
assert(!/softDailyLimit|hardDailyLimit/.test(refreshBody),
  "refresh does NOT touch soft/hard daily limits (score-only)");

if (failed > 0) { console.error(`\nengagement-score-attribution: ${failed} FAILED`); process.exit(1); }
console.log("\nengagement-score-attribution: all assertions passed");
