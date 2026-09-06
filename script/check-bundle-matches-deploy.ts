#!/usr/bin/env tsx
/**
 * Build-then-diff guard (2026-05-25).
 *
 * Catches the silent failure mode we have seen in production multiple times:
 *
 *   1. Someone edits server/*.ts.
 *   2. They run `npm run build` (rebuilds dist/index.cjs locally).
 *   3. They forget to SCP the new bundle to OVH (or only SCP the .cjs and
 *      forget dist/public/ — caught 2026-05-22 with the Promotions Feed
 *      page going missing because only dist/index.cjs was SCP'd).
 *   4. PM2 keeps running the OLD bundle. Source-of-truth in git no longer
 *      matches what is actually serving traffic. Diff-based root-cause
 *      analysis breaks.
 *
 * This script:
 *   A. Rebuilds dist/index.cjs from the current source tree.
 *   B. Hashes the freshly-built bundle (sha256).
 *   C. SSH's to OVH and hashes the live /home/ubuntu/mailforge/dist/index.cjs.
 *   D. Exits 1 with a clear diff message if the hashes disagree.
 *   E. Also hashes dist/public/index.html and the assets directory listing
 *      against the OVH copies to catch frontend-only drift.
 *
 * Required env: OVH_SSH_USER, OVH_SSH_HOST, OVH_SSH_PASSWORD (or key-auth).
 * Skips gracefully (exit 0 with SKIP message) if SSH creds unavailable —
 * makes it safe to wire into a local-dev pre-commit hook without breaking
 * anyone who isn't an ops operator.
 */
import { createHash } from "crypto";
import { readFileSync, existsSync, readdirSync, statSync } from "fs";
import { execSync, spawnSync } from "child_process";
import { join } from "path";

const REMOTE_DIR = "/home/ubuntu/mailforge";

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha256Listing(dir: string): string {
  // Stable hash of (filename, size) pairs sorted lex. Lets us detect
  // missing/added asset files without hashing megabytes of binary content.
  if (!existsSync(dir)) return "MISSING";
  const entries = readdirSync(dir)
    .map(f => {
      const full = join(dir, f);
      const s = statSync(full);
      return s.isFile() ? `${f}:${s.size}` : null;
    })
    .filter((x): x is string => x !== null)
    .sort();
  // Trailing newline matches the remote shell `echo`-per-line pipeline so
  // the two hashes agree byte-for-byte.
  return createHash("sha256").update(entries.join("\n") + "\n").digest("hex");
}

function sshRun(cmd: string): { ok: boolean; out: string; err: string } {
  const user = process.env.OVH_SSH_USER;
  const host = process.env.OVH_SSH_HOST;
  const pass = process.env.OVH_SSH_PASSWORD;
  if (!user || !host) {
    return { ok: false, out: "", err: "OVH_SSH_USER/OVH_SSH_HOST unset" };
  }
  const args = pass
    ? ["-e", "ssh", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10", `${user}@${host}`, cmd]
    : ["-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10", `${user}@${host}`, cmd];
  const bin = pass ? "sshpass" : "ssh";
  const env = pass ? { ...process.env, SSHPASS: pass } : process.env;
  const r = spawnSync(bin, args, { encoding: "utf8", env });
  return {
    ok: r.status === 0,
    out: (r.stdout || "").trim(),
    err: (r.stderr || "").trim(),
  };
}

let failures = 0;
const fail = (msg: string) => { console.error(`  [FAIL] ${msg}`); failures++; };
const pass = (msg: string) => console.log(`  [OK] ${msg}`);

console.log("[A] Rebuilding dist/index.cjs from current server/ source");
try {
  execSync("npm run build", { stdio: ["ignore", "pipe", "pipe"] });
  pass("local build clean");
} catch (e: any) {
  fail(`local build failed: ${e.message || e}`);
  console.error("\n❌ check-bundle-matches-deploy: build failed; cannot compare");
  process.exit(1);
}

console.log("[B] Hashing local artifacts");
if (!existsSync("dist/index.cjs")) {
  fail("dist/index.cjs missing after build — esbuild output path drift?");
  process.exit(1);
}
const localServerHash = sha256File("dist/index.cjs");
const localIndexHtmlHash = existsSync("dist/public/index.html")
  ? sha256File("dist/public/index.html")
  : "MISSING";
const localAssetsHash = sha256Listing("dist/public/assets");
pass(`local dist/index.cjs        sha256=${localServerHash.slice(0, 12)}`);
pass(`local dist/public/index.html sha256=${localIndexHtmlHash.slice(0, 12)}`);
pass(`local dist/public/assets/    listing=${localAssetsHash.slice(0, 12)}`);

console.log("[C] Hashing deployed artifacts on OVH");
const sshProbe = sshRun("echo ok");
if (!sshProbe.ok) {
  console.log(`  [SKIP] cannot reach OVH (${sshProbe.err || "no creds"}) — local-only guard run`);
  console.log("\n✅ check-bundle-matches-deploy: local build clean (remote check skipped)");
  process.exit(0);
}

const remoteServer = sshRun(`sha256sum ${REMOTE_DIR}/dist/index.cjs | awk '{print $1}'`);
const remoteIndexHtml = sshRun(`sha256sum ${REMOTE_DIR}/dist/public/index.html 2>/dev/null | awk '{print $1}'`);
const remoteAssetsListing = sshRun(
  // LC_ALL=C forces byte-order sort to match JS Array.sort() — without it,
  // locale-aware sort orders 'Dg7' before 'DLD' and the hash diverges from
  // the local hash (caught on this script's first prod run 2026-05-25).
  `cd ${REMOTE_DIR}/dist/public/assets 2>/dev/null && ls -1 | while read f; do echo "$f:$(stat -c%s "$f")"; done | LC_ALL=C sort | sha256sum | awk '{print $1}'`
);

if (!remoteServer.ok || !remoteServer.out) {
  fail(`could not read remote dist/index.cjs: ${remoteServer.err}`);
} else {
  pass(`remote dist/index.cjs        sha256=${remoteServer.out.slice(0, 12)}`);
  if (remoteServer.out !== localServerHash) {
    fail(`SERVER BUNDLE DRIFT: source rebuilds to ${localServerHash.slice(0, 12)} but OVH is serving ${remoteServer.out.slice(0, 12)}.`);
    fail(`  Likely cause: someone edited server/*.ts and committed, but skipped 'scp dist/index.cjs <ovh>:${REMOTE_DIR}/dist/index.cjs && pm2 restart mailforge --update-env'.`);
    fail(`  Fix: rebuild + SCP per the deploy recipe in replit.md.`);
  } else {
    pass("server bundle matches source");
  }
}

if (!remoteIndexHtml.ok || !remoteIndexHtml.out) {
  fail(`could not read remote dist/public/index.html: ${remoteIndexHtml.err}`);
} else {
  pass(`remote dist/public/index.html sha256=${remoteIndexHtml.out.slice(0, 12)}`);
  if (remoteIndexHtml.out !== localIndexHtmlHash) {
    fail(`INDEX.HTML DRIFT: local ${localIndexHtmlHash.slice(0, 12)} vs remote ${remoteIndexHtml.out.slice(0, 12)} — frontend bundle not SCP'd (caught 2026-05-22 Promotions Feed regression).`);
  } else {
    pass("index.html matches source");
  }
}

if (!remoteAssetsListing.ok || !remoteAssetsListing.out) {
  fail(`could not read remote dist/public/assets listing: ${remoteAssetsListing.err}`);
} else {
  pass(`remote dist/public/assets/    listing=${remoteAssetsListing.out.slice(0, 12)}`);
  if (remoteAssetsListing.out !== localAssetsHash) {
    fail(`ASSETS DRIFT: local listing ${localAssetsHash.slice(0, 12)} vs remote ${remoteAssetsListing.out.slice(0, 12)} — frontend assets not SCP'd.`);
  } else {
    pass("assets listing matches source");
  }
}

if (failures > 0) {
  console.error(`\n❌ check-bundle-matches-deploy: ${failures} drift(s) detected`);
  process.exit(1);
}
console.log("\n✅ check-bundle-matches-deploy: deployed bundle matches source tree");
process.exit(0);
