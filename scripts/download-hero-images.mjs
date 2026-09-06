#!/usr/bin/env node
/**
 * One-shot downloader for third-party hero images referenced in prod DB.
 *
 * Pulls every URL from:
 *   - brands.hero_image_url
 *   - templates.html (regex)
 *   - templates.metadata (regex over JSON)
 *
 * For each unique URL hosted on a whitelisted foreign host, downloads the
 * file to public/brand-heroes/{sha1[0..16]}.{ext}. Existing files are
 * skipped. Failures are logged and counted but do not abort the run.
 *
 * Run: node scripts/download-hero-images.mjs
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import pg from "pg";

const REWRITABLE_HOSTS = ["big-b0nus.com", "raw.githubusercontent.com"];
const HOST_REGEX = new RegExp(
  `https?://(?:${REWRITABLE_HOSTS.map(h => h.replace(/\./g, "\\.")).join("|")})/[^"'<>) \\s]+`,
  "gi"
);

const OUT_DIR = path.resolve(process.cwd(), "public", "brand-heroes");
fs.mkdirSync(OUT_DIR, { recursive: true });

function mapToLocalFilename(originalUrl) {
  const hash = crypto.createHash("sha1").update(originalUrl).digest("hex").slice(0, 16);
  const cleanUrl = originalUrl.split("?")[0].split("#")[0];
  const m = cleanUrl.match(/\.([a-zA-Z0-9]{2,5})$/);
  const ext = m ? m[1].toLowerCase() : "jpg";
  return `${hash}.${ext}`;
}

const conn = process.env.OVH_DATABASE_URL || process.env.DATABASE_URL;
if (!conn) {
  console.error("OVH_DATABASE_URL / DATABASE_URL not set");
  process.exit(1);
}

const client = new pg.Client({ connectionString: conn });
await client.connect();

const urls = new Set();

const r1 = await client.query("SELECT hero_image_url FROM brands WHERE hero_image_url IS NOT NULL AND hero_image_url <> ''");
for (const row of r1.rows) {
  for (const m of String(row.hero_image_url).matchAll(HOST_REGEX)) urls.add(m[0]);
}

const r2 = await client.query("SELECT html FROM templates WHERE html IS NOT NULL");
for (const row of r2.rows) {
  for (const m of String(row.html).matchAll(HOST_REGEX)) urls.add(m[0]);
}

const r3 = await client.query("SELECT metadata FROM templates WHERE metadata IS NOT NULL");
for (const row of r3.rows) {
  for (const m of JSON.stringify(row.metadata).matchAll(HOST_REGEX)) urls.add(m[0]);
}

await client.end();

console.log(`[download-hero-images] discovered ${urls.size} unique third-party URLs`);

let ok = 0, skipped = 0, failed = 0;
for (const url of urls) {
  const fname = mapToLocalFilename(url);
  const dest = path.join(OUT_DIR, fname);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    skipped++;
    continue;
  }
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "MailForge-AssetMirror/1.0 (+admin@play-777-now.com)" },
      redirect: "follow",
    });
    if (!res.ok) {
      console.warn(`  FAIL ${res.status} ${url}`);
      failed++;
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
      console.warn(`  EMPTY ${url}`);
      failed++;
      continue;
    }
    fs.writeFileSync(dest, buf);
    console.log(`  OK   ${buf.length.toString().padStart(7)} bytes  ${fname}  <-  ${url}`);
    ok++;
  } catch (e) {
    console.warn(`  ERR  ${url}: ${e?.message || e}`);
    failed++;
  }
}

console.log(`\n[download-hero-images] done. ok=${ok} skipped=${skipped} failed=${failed} total=${urls.size}`);
console.log(`[download-hero-images] files in ${OUT_DIR}`);
