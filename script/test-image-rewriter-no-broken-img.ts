/**
 * Regression guard: the hero-image rewriter must never emit a broken <img>.
 *
 * image-rewriter.ts rewrites whitelisted third-party image hosts to a locally
 * mirrored copy on the burner sending domain so the image origin aligns with
 * the From: domain (a major Gmail/Outlook deliverability signal). The critical
 * safety invariant is the MISS path: when the local mirror file does not exist
 * on disk, the rewriter MUST return the ORIGINAL url untouched (a working,
 * if unaligned, image) — it must NEVER substitute an empty string, a bare
 * host, or a guessed path that would render as a broken image in the inbox.
 * A broken hero image tanks engagement and trips "this looks like spam"
 * heuristics, so a silently-broken rewrite is worse than a non-aligned one.
 *
 * It must also keep the missingLocal observability counter so ops can see the
 * mirror gap (the audit reported a 0% hit rate that was invisible before).
 *
 * Pure source-grep: fails before any regression of the miss path can deploy.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-image-rewriter-no-broken-img]");

const src = readFileSync(resolve("server/services/image-rewriter.ts"), "utf8");

// 1. The miss path (local file absent) returns the original URL untouched.
if (!/if \(!localFileExists\(filename\)\)/.test(src)) {
  fail(`rewriter must branch on a missing local mirror (if (!localFileExists(filename)))`);
} else ok(`miss path branches on missing local mirror`);
if (!/return originalUrl;/.test(src)) {
  fail(`when the local mirror is missing, rewriter MUST 'return originalUrl' (never a broken substitution)`);
} else ok(`miss path returns the original URL untouched`);

// 2. The miss is observable (counter increment) so ops can mirror the file.
if (!/stats\.missingLocal\s*\+\+/.test(src)) {
  fail(`missingLocal counter must be incremented on a mirror miss (observability)`);
} else ok(`missingLocal counter incremented on miss`);

// 3. The rewriter never substitutes an empty string for an image URL.
if (/return\s*(""|'')\s*;/.test(src)) {
  fail(`image-rewriter must never 'return ""' — that produces a broken <img>`);
} else ok(`no empty-string substitution anywhere in the rewriter`);

// 4. The hit path serves from /brand-heroes/ on the resolved aligned host.
if (!/\$\{host\}\/brand-heroes\/\$\{filename\}/.test(src)) {
  fail(`hit path must serve from \${host}/brand-heroes/\${filename} (aligned origin)`);
} else ok(`hit path serves aligned /brand-heroes/ URL`);

if (failures > 0) {
  console.error(`\n[test-image-rewriter-no-broken-img] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-image-rewriter-no-broken-img] PASS\n`);
