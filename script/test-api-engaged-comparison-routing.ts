/**
 * Regression: API engaged-comparison routing (2026-06) — to get a fair
 * provider comparison WITHOUT re-tripping SES/Mailgun, a tunable share of the
 * CLEAN ENGAGED segment is routed to the API providers and cold/Gmail mail is
 * kept off them. This is the inverse of the legacy default (engaged→SMTP,
 * cold/Gmail→API) which fed the API nodes the coldest segment and latched them.
 *
 * Locks the invariants so the routing cannot silently regress to "cold mail on
 * the API nodes":
 *
 *   [A] multi-node-processor.ts derives API_ENGAGED_COMPARISON_SHARE from
 *       OVH_API_ENGAGED_COMPARISON_SHARE, clamped to (0,1], DEFAULT 0 (= off,
 *       zero behavior change).
 *   [B] The split is decided once per message: when share>0 the candidate pool
 *       (effectiveStatuses) is filtered to API-only ONLY for engaged recipients
 *       sampled into the comparison, and SMTP-only otherwise (incl. all cold
 *       mail) — so the API providers never receive cold/unengaged mail.
 *   [C] The sample decision uses recipientEngaged AND a random draw against the
 *       share, AND requires apiAvailable (never sample to API when none are up).
 *   [D] The filtered pool is what the dispatch loop + Gmail/engagement gates
 *       actually consume (effectiveStatuses), and it never empties the pool.
 *
 * Pure unit test: no DB, source-grep only. Exits 0 on pass, 1 on any fail.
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
function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

const src = read("server/services/multi-node-processor.ts");

console.log("[A] flag derivation, clamped, default OFF");
assert(
  /OVH_API_ENGAGED_COMPARISON_SHARE/.test(src),
  "reads OVH_API_ENGAGED_COMPARISON_SHARE",
);
assert(
  /const\s+API_ENGAGED_COMPARISON_SHARE\s*=/.test(src),
  "derives API_ENGAGED_COMPARISON_SHARE constant",
);
assert(
  /\|\|\s*"0"/.test(src),
  "defaults to 0 (off) when env unset",
);
assert(
  /v\s*>\s*0\s*&&\s*v\s*<=\s*1/.test(src),
  "clamps to the (0,1] range",
);

console.log("[B] pool is filtered (API-only vs SMTP-only) and gated on share>0");
assert(
  /effectiveStatuses/.test(src),
  "introduces an effectiveStatuses candidate pool",
);
assert(
  /if\s*\(\s*API_ENGAGED_COMPARISON_SHARE\s*>\s*0\s*\)/.test(src),
  "only re-routes when share > 0 (default path untouched)",
);
assert(
  /filter\(\s*s\s*=>\s*s\.node\.type\s*!==\s*"smtp"\s*\)/.test(src),
  "can filter to API-only (engaged sample)",
);
assert(
  /filter\(\s*s\s*=>\s*s\.node\.type\s*===\s*"smtp"\s*\)/.test(src),
  "can filter to SMTP-only (cold mail + non-sampled engaged)",
);

console.log("[C] sample decision: engaged AND random<share AND apiAvailable");
assert(
  /recipientEngaged\s*&&\s*apiAvailable\s*&&\s*Math\.random\(\)\s*<\s*API_ENGAGED_COMPARISON_SHARE/.test(src),
  "sampledToApi requires engaged + apiAvailable + random draw under share",
);

console.log("[D] filtered pool is consumed by the dispatch loop and never empties");
assert(
  /for\s*\(\s*const\s+s\s+of\s+effectiveStatuses\s*\)/.test(src),
  "the main candidate loop iterates effectiveStatuses",
);
assert(
  /hasApiNodes\s*=\s*effectiveStatuses\.some/.test(src),
  "the Gmail/engagement gate reads hasApiNodes from effectiveStatuses",
);
assert(
  /if\s*\(\s*filtered\.length\s*>\s*0\s*\)/.test(src),
  "never empties the pool — only applies the filter when it leaves candidates",
);

if (failed > 0) {
  console.error(`\nFAILED: ${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nPASS: API engaged-comparison routing invariants hold");
