/**
 * Regression guard: OVH routing engagement gate must stay MPP-safe.
 *
 * The contact-level engagement gate in multi-node-processor.ts decides whether
 * a recipient is "engaged" (keep them on the clean SMTP/OVH IPs) or "cold"
 * (overflow to API providers). Two invariants protect both deliverability AND
 * the marketable list:
 *
 *   1. BOT/MPP OPENS MUST BE FILTERED OUT of the open branch. Apple Mail
 *      Privacy Protection and Gmail's image proxy pre-fetch the open pixel,
 *      so counting raw opens would mark genuinely-cold contacts as "engaged"
 *      and burn the high-reputation IP pool with cold mail — the exact failure
 *      this gate exists to prevent. Default MUST be ON.
 *
 *   2. CLICKS MUST BE TRUSTED (no bot filter on the click branch). A click is
 *      a real human action — pre-fetchers don't follow links, and bot clicks
 *      are already stripped at ingest. Clicks therefore get the longer memory
 *      window and carry the engagement signal for the large (and growing)
 *      population of humans who block the open pixel. Removing the click branch
 *      or wrapping it in the bot filter would silently re-introduce the MPP
 *      blindness and shrink who counts as engaged.
 *
 * Pure source-grep: if anyone weakens the gate this fails before it can deploy.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-engagement-gate-bot-filter]");

const src = readFileSync(resolve("server/services/multi-node-processor.ts"), "utf8");

// 1. Bot filtering on opens defaults ON (only an explicit "false" disables it).
if (!/OVH_ENGAGEMENT_FILTER_BOTS\s*\|\|\s*"true"/.test(src)) {
  fail(`ENGAGEMENT_FILTER_BOTS must default to "true" (open-pixel bot filter on by default)`);
} else ok(`bot filter on opens defaults ON`);
if (!/ENGAGEMENT_FILTER_BOTS[\s\S]{0,40}!==\s*"false"/.test(src)) {
  fail(`ENGAGEMENT_FILTER_BOTS must only be disabled by an explicit "false"`);
} else ok(`bot filter only disabled by explicit "false"`);

// 2. The bot filter predicate targets meta->>'isBot'.
if (!/botFilter\s*=\s*ENGAGEMENT_FILTER_BOTS/.test(src) || !/botFilter[\s\S]{0,160}meta->>'isBot'/.test(src)) {
  fail(`botFilter must be derived from ENGAGEMENT_FILTER_BOTS and test meta->>'isBot'`);
} else ok(`botFilter predicate filters meta->>'isBot'`);

// 3. The OPEN branch interpolates the bot filter.
if (!/event_type = 'opened'[\s\S]{0,120}\$\{botFilter\}/.test(src)) {
  fail(`open branch must interpolate \${botFilter} (bot opens excluded)`);
} else ok(`open branch applies the bot filter`);

// 4. The CLICK branch exists, is OR'd in, and is NOT bot-filtered (clicks trusted).
if (!/event_type = 'clicked'/.test(src)) {
  fail(`click branch (event_type = 'clicked') must remain — clicks carry engagement for pixel-blockers`);
} else ok(`click branch present (clicks trusted as the human signal)`);
const botFilterUses = (src.match(/\$\{botFilter\}/g) || []).length;
if (botFilterUses !== 1) {
  fail(`expected exactly ONE \${botFilter} interpolation (on opens only); found ${botFilterUses} — a click branch must never be bot-filtered`);
} else ok(`exactly one bot-filter interpolation (clicks not bot-filtered)`);

// 5. The gate is an OR of opens and clicks (not AND — either signal qualifies).
if (!/event_type = 'opened'[\s\S]{0,200}OR[\s\S]{0,200}event_type = 'clicked'/.test(src)) {
  fail(`engagement gate must be (opened OR clicked), not AND`);
} else ok(`engagement gate uses OR semantics (opened OR clicked)`);

if (failures > 0) {
  console.error(`\n[test-engagement-gate-bot-filter] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-engagement-gate-bot-filter] PASS\n`);
