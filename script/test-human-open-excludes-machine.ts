/**
 * Regression guard: human-open metrics exclude machine opens (2026-07-05).
 *
 * Bug: provider (Mailgun/SES) webhooks stamp opened events with
 * meta.openSource='machine' but do NOT set meta.isBot='true'. The dashboard /
 * analytics human-open filters excluded only isBot='true', so machine opens
 * (provider pixel prefetch — same bucket as Gmail Image Proxy) inflated the
 * human open rate.
 *
 * Fix: every human-open metric filter in storage.ts now ALSO excludes
 * openSource='machine'. (The pixel-path recordOpen dedup filter is intentionally
 * left untouched — it is not a human-metric aggregate.)
 *
 * This static guard counts the machine exclusions and verifies each named
 * human-open filter var carries it, so a future edit cannot silently drop one
 * and re-inflate the metric.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-human-open-excludes-machine]");

const src = readFileSync(resolve("server/storage.ts"), "utf8");

const machineExclusions = (src.match(/->>'openSource'\)?::text\s*!=\s*'machine'/g) || []).length;
if (machineExclusions < 9) fail(`expected >= 9 machine-open exclusions across human-open metrics, found ${machineExclusions}`);
else ok(`${machineExclusions} machine-open exclusions present across human-open metrics`);

for (const v of ["notBotCondition", "notBotFilter", "notBotTimeline", "notBotProv", "notBotCamp"]) {
  const re = new RegExp(`const\\s+${v}\\s*=\\s*sql\`[\\s\\S]*?openSource[\\s\\S]*?!=\\s*'machine'`);
  if (!re.test(src)) fail(`${v} no longer excludes machine opens`);
  else ok(`${v} excludes machine opens`);
}

// getCampaignNodeStats "real opens" must be human-only. Previously it computed
// realOpens = opens - botOpens (bot = isBot='true' only), which still counted
// machine opens as human. It now derives realOpens from a human_open_count that
// excludes BOTH isBot='true' AND openSource='machine'.
if (!/human_open_count/.test(src)) fail("getCampaignNodeStats no longer computes a human_open_count");
else ok("getCampaignNodeStats computes a human_open_count");

if (!/const\s+realOpens\s*=\s*Number\(row\.human_opens/.test(src)) fail("getCampaignNodeStats realOpens no longer derives from human_opens (may re-count machine opens)");
else ok("getCampaignNodeStats realOpens derives from human-only count");

if (/const\s+realOpens\s*=\s*opens\s*-\s*botOpens/.test(src)) fail("getCampaignNodeStats still uses realOpens = opens - botOpens (machine opens leak into human metric)");
else ok("getCampaignNodeStats no longer uses the buggy opens - botOpens formula");

if (failures > 0) {
  console.error(`\n[test-human-open-excludes-machine] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log("\n[test-human-open-excludes-machine] PASS\n");
