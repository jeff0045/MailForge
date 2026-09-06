/**
 * Regression: brain-callback retry classification (2026-05-27 incident).
 *
 * Locks in the post-incident decision that 401 (and 408/429/5xx/network)
 * must auto-retry, while only a small allowlist of real client-side bugs
 * (400/403/404/410/422) stays terminal. Before this fix, a 3h Brain deploy
 * gap wedged 1,970 callbacks that required manual SQL to recover.
 *
 * Also locks the backoff curve so future "tighten the retries" PRs can't
 * silently turn 60s→2h into something tighter than the operator-alert
 * window can absorb.
 */
import { readFileSync } from "fs";
import {
  PERMANENT_HTTP_STATUSES,
  isPermanentCallbackStatus,
  backoffMs,
  MAX_ATTEMPTS,
} from "../server/services/callback-outbox-worker";

let failed = 0;
function check(label: string, cond: boolean, detail?: string) {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

console.log("[A] Permanent allowlist contains only known client-side bugs");
const EXPECTED_PERMANENT = [400, 403, 404, 410, 422];
check(
  `set size = ${EXPECTED_PERMANENT.length}`,
  PERMANENT_HTTP_STATUSES.size === EXPECTED_PERMANENT.length,
  `got size=${PERMANENT_HTTP_STATUSES.size}`,
);
for (const s of EXPECTED_PERMANENT) {
  check(`${s} is permanent`, isPermanentCallbackStatus(s));
}

console.log("\n[B] Transient statuses must retry (NOT permanent)");
const MUST_RETRY = [401, 408, 429, 500, 502, 503, 504, 522, 524];
for (const s of MUST_RETRY) {
  check(`${s} is retryable`, !isPermanentCallbackStatus(s));
}

console.log("\n[C] 401 specifically — incident regression");
check(
  "401 NOT in PERMANENT_HTTP_STATUSES",
  !PERMANENT_HTTP_STATUSES.has(401),
  "regression of 2026-05-27 outage: 401 wedges callbacks for hours during Brain deploy gaps",
);

console.log("\n[D] Backoff curve: 60s → 5m → 30m → 2h");
const EXPECTED_CURVE = [
  { attempt: 1, ms: 60_000, label: "60s" },
  { attempt: 2, ms: 300_000, label: "5m" },
  { attempt: 3, ms: 1_800_000, label: "30m" },
  { attempt: 4, ms: 7_200_000, label: "2h" },
];
for (const { attempt, ms, label } of EXPECTED_CURVE) {
  const got = backoffMs(attempt);
  check(`attempt=${attempt} → ${label}`, got === ms, `got ${got}ms`);
}
// Final attempt clamps to last value (worker marks dead at MAX_ATTEMPTS=5)
check(
  "attempt=5 clamps to 2h (worker marks dead before scheduling)",
  backoffMs(5) === 7_200_000,
  `got ${backoffMs(5)}ms`,
);

console.log("\n[D2] MAX_ATTEMPTS policy locked at 5 (~2h40m total to dead)");
check(
  "MAX_ATTEMPTS === 5",
  MAX_ATTEMPTS === 5,
  `got ${MAX_ATTEMPTS} — tightening this without an explicit Brain agreement re-opens the 2026-05-27 incident class (deploy gaps shorter than the cumulative backoff would no longer self-heal)`,
);

console.log("\n[E] Static-grep: no remaining hardcoded '4xx = permanent' branch");
const src = readFileSync("server/services/callback-outbox-worker.ts", "utf8");
check(
  "old `resp.status >= 400 && resp.status < 500` branch removed",
  !/resp\.status\s*>=\s*400\s*&&\s*resp\.status\s*<\s*500/.test(src),
  "the pre-incident permanent-4xx classifier must not return — use isPermanentCallbackStatus()",
);
check(
  "isPermanentCallbackStatus() is the classifier on the response path",
  /isPermanentCallbackStatus\(resp\.status\)/.test(src),
);

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll callback retry-classification assertions passed");
process.exit(0);
