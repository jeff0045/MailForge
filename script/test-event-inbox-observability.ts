/**
 * Regression: B-OBS (2026-05-22) — event_inbox observability surfaces.
 *
 * Locks five contract invariants so a future refactor cannot silently
 * remove the new gauges or escalate them to a 503 (re-creating the
 * blind spot that hid the May-2026 phantom 401 storm for 5 days):
 *
 *   [A] server/utils/event-inbox-stats.ts exports getEventInboxHealth
 *       returning the exact shape /api/health + /api/v1/callbacks/health
 *       depend on.
 *   [B] server/routes.ts /api/health body includes `eventInboxHealth`
 *       and the handler is wired to call getEventInboxHealth().
 *   [C] /api/health NEVER 503s for eventInbox degraded (body-flag only,
 *       same contract as queue/callback/webhook health).
 *   [D] server/routes.ts /api/v1/callbacks/health body includes the
 *       parallel `eventInbox` key — the CallbackHealthBody interface
 *       must list it as a required field.
 *   [E] Threshold env-var names match the documentation in docs/operations.md
 *       (EVENT_INBOX_DEPTH_WARN, EVENT_INBOX_OLDEST_WARN_SECONDS,
 *       EVENT_INBOX_DEAD_WARN). Drift here means an operator's
 *       carefully-tuned alert thresholds silently go to defaults on
 *       rename — exactly the regression we are guarding against.
 *
 * Pure unit test: no DB. Reads source files and asserts static shape +
 * documentation parity. Exits 0 on pass, 1 on any failure.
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

// ---------------------------------------------------------------------------
console.log("[A] server/utils/event-inbox-stats.ts shape");
const statsSrc = read("server/utils/event-inbox-stats.ts");
assert(
  /export\s+(?:async\s+)?function\s+getEventInboxHealth\s*\(/.test(statsSrc),
  "exports getEventInboxHealth",
);
assert(
  /export\s+interface\s+EventInboxHealth/.test(statsSrc),
  "exports EventInboxHealth interface",
);
for (const k of [
  "degraded",
  "pending",
  "processing",
  "dead",
  "processedLastHour",
  "oldestPendingAgeSeconds",
  "reasons",
  "thresholds",
]) {
  assert(new RegExp(`\\b${k}\\b`).test(statsSrc), `EventInboxHealth includes \`${k}\``);
}
assert(
  /event_inbox/.test(statsSrc) && /status\s+IN\s*\(\s*'pending'/.test(statsSrc),
  "queries event_inbox table for pending/processing/dead",
);

// ---------------------------------------------------------------------------
console.log("[B] /api/health wires getEventInboxHealth + surfaces eventInboxHealth");
const routesSrc = read("server/routes.ts");
assert(
  /from\s+["']\.\/utils\/event-inbox-stats["']/.test(routesSrc),
  "routes.ts imports from ./utils/event-inbox-stats",
);
assert(
  /eventInboxHealth\s*:\s*eih\s*\?/.test(routesSrc),
  "/api/health body includes `eventInboxHealth` key",
);
assert(
  /getEventInboxHealth\s*\(\s*\)/.test(routesSrc),
  "/api/health handler calls getEventInboxHealth()",
);

// ---------------------------------------------------------------------------
console.log("[C] /api/health body-flag-only contract preserved");
// The 503 escalation MUST be limited to staleWorkers only — same contract
// as the existing callbackHealth / webhookHealth / queueHealth blocks.
// We assert the exact line: `const httpStatus = staleWorkers.length > 0 ? 503 : 200;`
assert(
  /httpStatus\s*=\s*staleWorkers\.length\s*>\s*0\s*\?\s*503\s*:\s*200/.test(routesSrc),
  "503 escalation gated solely on staleWorkers (eventInbox stays body-flag only)",
);
// And: eih.degraded MUST NOT appear in any conditional that controls httpStatus.
const httpStatusLine = routesSrc
  .split("\n")
  .find((l) => /httpStatus\s*=\s*staleWorkers/.test(l)) ?? "";
assert(
  !/eih\b/.test(httpStatusLine),
  "eih.degraded does NOT factor into httpStatus computation",
);

// ---------------------------------------------------------------------------
console.log("[D] /api/v1/callbacks/health body includes parallel eventInbox key");
assert(
  /eventInbox\s*:\s*eventInbox\s*\?/.test(routesSrc) ||
    /eventInbox\s*:\s*\{[\s\S]{0,400}?degraded:\s*eventInbox\.degraded/.test(routesSrc),
  "/api/v1/callbacks/health body populates `eventInbox` from getEventInboxHealth",
);
// CallbackHealthBody interface MUST declare eventInbox so TS catches
// regressions if anyone removes the field from the JSON.
const cbBodyDecl = routesSrc.match(/interface\s+CallbackHealthBody\s*\{[\s\S]*?\n\s*\}/);
assert(!!cbBodyDecl, "CallbackHealthBody interface present in routes.ts");
if (cbBodyDecl) {
  assert(
    /eventInbox\s*:/.test(cbBodyDecl[0]),
    "CallbackHealthBody includes `eventInbox` field",
  );
}

// ---------------------------------------------------------------------------
console.log("[E] Threshold env var names match docs/operations.md");
for (const env of [
  "EVENT_INBOX_DEPTH_WARN",
  "EVENT_INBOX_OLDEST_WARN_SECONDS",
  "EVENT_INBOX_DEAD_WARN",
]) {
  assert(
    new RegExp(`process\\.env\\.${env}`).test(statsSrc),
    `event-inbox-stats.ts reads process.env.${env}`,
  );
}
// Optional env feature flags are documented authoritatively in
// docs/operations.md (replit.md § Optional env feature flags points there).
const opsDoc = read("docs/operations.md");
for (const env of [
  "EVENT_INBOX_DEPTH_WARN",
  "EVENT_INBOX_OLDEST_WARN_SECONDS",
  "EVENT_INBOX_DEAD_WARN",
]) {
  assert(opsDoc.includes(env), `docs/operations.md documents ${env}`);
}

// ---------------------------------------------------------------------------
if (failed === 0) {
  console.log("\nPASS: event_inbox observability locked.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
