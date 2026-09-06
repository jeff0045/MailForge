/**
 * Regression guard: /api/brain-deliveries status aggregate is window-bounded,
 * and /api/analytics/subject-performance stays sane (audit 2026-08-08).
 *
 * Why: the brain-deliveries dashboard aggregated the ENTIRE historical
 * send_queue on every load (no date predicate) — cost grew forever with
 * history (4.7M+ events at time of fix). Now bounded to 90 days.
 *
 * The subject-performance endpoint (added same audit) must keep its
 * human-open filter, minimum-volume HAVING clause, and window bound so it
 * can't regress into an unbounded or bot-polluted report.
 */
import { readFileSync } from "fs";

let failures = 0;
const check = (name: string, ok: boolean, detail?: string) => {
  if (ok) console.log(`  OK:   ${name}`);
  else { console.error(`  FAIL: ${name}${detail ? " — " + detail : ""}`); failures++; }
};

console.log("[test-brain-deliveries-bounded]");

const src = readFileSync("server/routes.ts", "utf8");

// 1. brain-deliveries all-time aggregate is bounded
const bdStart = src.indexOf('app.get("/api/brain-deliveries"');
check("brain-deliveries route exists", bdStart > -1);
const bdBody = src.slice(bdStart, src.indexOf("hourlyTrend", bdStart));
const statusAgg = bdBody.slice(bdBody.indexOf("brainStats"), bdBody.indexOf("statusCounts"));
check("status aggregate has 90-day bound", statusAgg.includes("INTERVAL '90 days'"), "unbounded full-history scan regressed");
check("bound applies to the GROUP BY status query", statusAgg.includes("GROUP BY status"));

// 2. subject-performance endpoint invariants
const spStart = src.indexOf('app.get("/api/analytics/subject-performance"');
check("subject-performance route exists", spStart > -1);
const spBody = src.slice(spStart, spStart + 4000);
check("window bounded via days param", spBody.includes("days") && spBody.includes("::interval"));
check("days clamped to <= 30 (90d measured ~5.5s on prod)", spBody.includes("1), 30)"));
check("human-open filter present", spBody.includes("'human'") && spBody.includes("isBot"));
// promotion_sends.send_queue_id is NULL in production (verified 2026-08-08) —
// joining on it silently returns all-zero opens/clicks. Must join contact+campaign
// with a bounded post-send attribution window.
check("events joined via contact+campaign, NOT send_queue_id",
  spBody.includes("e_open.contact_id = ps.contact_id") && !spBody.includes("e_open.send_queue_id"));
check("attribution window bounded", spBody.includes("INTERVAL '7 days'"));
check("minimum-volume HAVING clause", /HAVING COUNT\(\*\) >= \d+/.test(spBody));
check("result LIMITed", /LIMIT 100/.test(spBody));

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
