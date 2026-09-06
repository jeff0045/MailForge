/**
 * Regression guard for Bug B (2026-05-22).
 *
 * The 3-class open classifier (`classifyOpenSource(ua) →
 * 'human' | 'machine' | 'bot'` in shared/bot-detection.ts, locked by
 * script/test-open-pixel-bot-filter.ts) was being called at both
 * tracking sites in server/routes.ts — but its return value `openSource`
 * was only fed through `isBotOpenLegacy(openType)` and discarded. The
 * meta JSON written to events.meta only contained `openType` (string)
 * and legacy `isBot` (bool). All downstream queries read meta->>'isBot',
 * so the 3-class signal never landed in queryable form.
 *
 * The fix adds `openSource` as its own key in the openMeta object passed
 * to storage.recordOpen at both call sites. This test pins both sites
 * statically so a refactor cannot drop one without breaking the other.
 *
 * For runtime drift (i.e. the meta lands but is empty in prod) the daily
 * sanity probe asserts on the live `events.meta ? 'openSource'` ratio.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-open-source-persisted]");

const routes = readFileSync(resolve("server/routes.ts"), "utf8");

// 1. There MUST be at least 2 sites that write `openSource` into a meta
//    object literal (one for the GET pixel handler, one for the POST
//    /api/track/open handler).
const literalMatches = routes.match(/openSource[,\s]/g) ?? [];
if (literalMatches.length < 2) {
  fail(`expected >=2 references to openSource in server/routes.ts, found ${literalMatches.length}`);
} else ok(`found ${literalMatches.length} references to openSource in routes.ts`);

// 2. Both recordOpen call sites must be preceded (within ~30 lines above)
//    by an openMeta/object literal containing `openSource,` or
//    `openSource:`. We approximate by finding each recordOpen call and
//    walking back to the nearest meta object literal.
const recordOpenCalls = [...routes.matchAll(/storage\.recordOpen\([^)]*\)/g)];
if (recordOpenCalls.length < 2) {
  fail(`expected >=2 storage.recordOpen() calls in routes.ts, found ${recordOpenCalls.length}`);
}
for (const m of recordOpenCalls) {
  const idx = m.index ?? 0;
  // Look back up to 1500 chars for the enclosing meta object.
  const window = routes.slice(Math.max(0, idx - 1500), idx + (m[0]?.length ?? 0));
  if (!/openSource/.test(window)) {
    fail(`storage.recordOpen at offset ${idx} has no openSource in its 1500-char preceding window`);
  } else {
    ok(`storage.recordOpen at offset ${idx}: openSource present in meta construction`);
  }
}

// 3. classifyOpenSource import must still be present.
if (!/classifyOpenSource/.test(routes)) {
  fail(`routes.ts no longer imports classifyOpenSource`);
} else ok(`routes.ts retains classifyOpenSource usage`);

// 3b. Provider-webhook 'opened' writes must also stamp openSource (the
//     architect-flagged MEDIUM gap). Without this, the P2 probe will
//     false-fire as soon as MG/SG webhook opens flow in.
const mg = readFileSync(resolve("server/api/webhooks/mailgun.ts"), "utf8");
const sg = readFileSync(resolve("server/api/webhooks/sendgrid.ts"), "utf8");
if (!/openSource/.test(mg)) {
  fail(`server/api/webhooks/mailgun.ts no longer stamps openSource on opened events`);
} else ok(`mailgun webhook stamps openSource on opened events`);
if (!/openSource/.test(sg)) {
  fail(`server/api/webhooks/sendgrid.ts no longer stamps openSource on opened events`);
} else ok(`sendgrid webhook stamps openSource on opened events`);

// 4. The classifier source must still emit exactly 3 classes — guard against
//    a "simplification" PR collapsing it back to binary.
const botSrc = readFileSync(resolve("shared/bot-detection.ts"), "utf8");
const has3Classes = /['"]human['"]/.test(botSrc) &&
                    /['"]machine['"]/.test(botSrc) &&
                    /['"]bot['"]/.test(botSrc);
if (!has3Classes) {
  fail(`shared/bot-detection.ts no longer references all 3 classes ('human'|'machine'|'bot')`);
} else ok(`shared/bot-detection.ts retains 3-class taxonomy`);

if (failures > 0) {
  console.error(`\n[test-open-source-persisted] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-open-source-persisted] PASS\n`);
