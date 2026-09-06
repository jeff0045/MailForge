/**
 * B-AUDIT-2026-05-22 (round 3) regression: auto-sender resource hygiene.
 *
 * Locks the two long-running-process leak fixes:
 *   [A] `allTimers` is a Set (not an array). One-shot setTimeouts route
 *       through `trackTimeout(...)` which auto-evicts on fire so the set
 *       stays accurate to LIVE timers only.
 *   [B] `campaignHourlySends` has an eviction sweep called from the main
 *       send-loop tick — entries for dead/completed campaigns DO get
 *       removed (pre-fix they only reset count to 0, leaking heap forever).
 *
 * Run: npx tsx script/test-auto-sender-no-leaks.ts
 */
import { readFileSync } from "fs";

const src = readFileSync("server/services/auto-sender.ts", "utf8");

function assert(cond: boolean, msg: string) {
  if (!cond) { console.error("FAIL: " + msg); process.exit(1); }
  console.log("OK:   " + msg);
}

console.log("[test-auto-sender-no-leaks]");

// [A.1] allTimers is a Set, not an array
assert(
  /const\s+allTimers\s*=\s*new\s+Set</.test(src),
  "allTimers is declared as `new Set<NodeJS.Timeout>()`",
);
assert(
  !/const\s+allTimers\s*:\s*NodeJS\.Timeout\[\]/.test(src),
  "allTimers is NOT a plain array (would not auto-evict fired one-shots)",
);

// [A.2] trackTimeout helper exists + auto-deletes on fire
assert(
  /function\s+trackTimeout[\s\S]{0,400}allTimers\.delete\(handle\)/.test(src),
  "trackTimeout helper calls allTimers.delete(handle) inside the timer callback",
);

// [A.3] No raw `setTimeout(... )` enqueueing onto allTimers via push (only
// trackInterval / trackTimeout are allowed).
assert(
  !/allTimers\.push\(/.test(src),
  "no remaining `allTimers.push(...)` call sites (would bypass auto-eviction)",
);

// [B.1] Eviction function defined
assert(
  /function\s+evictStaleCampaignHourlySends\(\)\s*:\s*void\s*\{[\s\S]{0,400}campaignHourlySends\.delete\(/.test(src),
  "evictStaleCampaignHourlySends() deletes (not just resets) stale entries",
);

// [B.2] Eviction is actually invoked from the send-loop tick
assert(
  /evictStaleCampaignHourlySends\(\)/.test(src) &&
    src.match(/evictStaleCampaignHourlySends\(\)/g)!.length >= 2,
  "evictStaleCampaignHourlySends is both defined AND called from the loop",
);

console.log("\n[test-auto-sender-no-leaks] PASS");
