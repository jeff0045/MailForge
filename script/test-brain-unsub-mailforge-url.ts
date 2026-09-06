/**
 * Regression guard: Brain-path sends must carry a MailForge-minted tokenized
 * unsubscribe URL, not Brain's dead admin URL (2026-07-23).
 *
 * Bug: List-Unsubscribe for source=brain_api sends was
 * rewriteUnsubscribeHost(payload.unsubscribeUrl) — Brain's URL shape is
 * /api/unsubscribe?userId=…&token=… which (a) 401s on Brain's admin host and
 * (b) after host-rewrite lands on a path MailForge has no route for (its
 * routes are /api/unsubscribe/:contactId). Gmail one-click POSTs 404'd and
 * body links rendered the SPA → zero successful unsubscribes since ~April →
 * spam-marks → reputation collapse.
 *
 * Fix: multi-node-processor mints https://t.<domain>/api/unsubscribe/<contactId>[/<brandId>]?t=<hmac>
 * for the header and the /unsubscribe/ page URL for body links, replacing all
 * Brain-shape (/api/unsubscribe?…) links.
 *
 * STATIC test (source grep — no DB). Run: npx tsx script/test-brain-unsub-mailforge-url.ts
 */
import { readFileSync } from "fs";

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-brain-unsub-mailforge-url]");

const src = readFileSync("server/services/multi-node-processor.ts", "utf8");

// 1. Static import of the token generator (hot path — no dynamic import).
if (/import\s*\{\s*generateUnsubscribeToken\s*\}\s*from\s*"\.\.\/utils\/unsubscribe-token"/.test(src)) {
  ok("generateUnsubscribeToken statically imported");
} else fail("generateUnsubscribeToken must be statically imported in multi-node-processor");

// 2. Header prefers the MailForge-minted URL with host-rewrite only as fallback.
if (/brainUnsubHeaderUrl\s*\?\?\s*rewriteUnsubscribeHost\(payload\.unsubscribeUrl/.test(src)) {
  ok("List-Unsubscribe prefers brainUnsubHeaderUrl with rewrite fallback");
} else fail("List-Unsubscribe must prefer brainUnsubHeaderUrl (?? rewriteUnsubscribeHost fallback)");

// 3. Minted header URL is the tokenized path-param shape on t.<domain>.
if (/brainUnsubHeaderUrl\s*=\s*`https:\/\/\$\{unsubHost\}\/api\/unsubscribe\/\$\{payload\.contactId\}\$\{brandSuffix\}\?t=\$\{unsubToken\}`/.test(src)) {
  ok("header URL is tokenized /api/unsubscribe/<contactId> on t-host");
} else fail("header URL must be https://t.<domain>/api/unsubscribe/<contactId>[/<brandId>]?t=<token>");

// 4. Body links: Brain-shape query-string unsubscribe URLs replaced in html.
if (/\/api\\\/unsubscribe\\\?/.test(src) && /html\.replace\(BRAIN_UNSUB_RE/.test(src)) {
  ok("Brain-shape body links replaced via BRAIN_UNSUB_RE");
} else fail("html must replace Brain-shape /api/unsubscribe?… links");

// 5. renderedText path also aligned.
if (/textBody\s*=\s*textBody\.replace\(\/https\?/.test(src) || /textBody\.replace\([^)]*api\\\/unsubscribe\\\?/.test(src)) {
  ok("renderedText unsubscribe links also replaced");
} else fail("payload.renderedText must have Brain-shape unsubscribe links replaced");

// 6. Behavioral: replacement regex swaps Brain shape but preserves MailForge's own shape.
const BRAIN_UNSUB_RE = /https?:\/\/[^\s"'<>]*\/api\/unsubscribe\?[^\s"'<>]*/gi;
const page = "https://t.example.com/unsubscribe/42/3?t=tok";
const sample = `<a href="https://admin.play-777-now.com/api/unsubscribe?userId=1&amp;token=x">u</a>` +
  `<a href="https://t.example.com/api/unsubscribe?userId=1&token=x">u2</a>` +
  `<a href="https://t.example.com/api/unsubscribe/55?t=own">keep</a>`;
const out = sample.replace(BRAIN_UNSUB_RE, page);
if (!/api\/unsubscribe\?/.test(out) && out.includes("/api/unsubscribe/55?t=own") && out.split(page).length === 3) {
  ok("regex behavioral check: Brain shapes replaced, MailForge shape preserved");
} else fail(`regex behavioral check failed: ${out}`);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll checks passed.");
