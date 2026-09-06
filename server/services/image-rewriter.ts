/**
 * Hero Image Rewriter
 *
 * Replaces third-party image hosts (big-b0nus.com, raw.githubusercontent.com)
 * with locally-served copies under /brand-heroes/{file}, served from the
 * same burner sending domain that delivered the email. This aligns image
 * origin with the From: domain — the single biggest deliverability signal
 * Gmail/Outlook use to decide whether to load images and how to score the
 * sender's reputation.
 *
 * Behaviour:
 *   - Only rewrites URLs from a fixed whitelist of foreign hosts.
 *   - Derives a deterministic local filename from sha1(originalUrl).
 *   - If the local file does not exist on disk, leaves the original URL
 *     intact (graceful fallback — never produces a broken <img>).
 *   - When `sendingDomain` is not supplied, uses IMAGE_HOST env var, then
 *     falls back to play-777-now.com.
 *
 * Stored templates are NOT modified. The rewriter operates on the outgoing
 * HTML stream only, so it can be disabled instantly by removing the call
 * site in injectTracking().
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";

const REWRITABLE_HOSTS = [
  "big-b0nus.com",
  "raw.githubusercontent.com",
];

const HOST_REGEX = new RegExp(
  `https?://(?:${REWRITABLE_HOSTS.map(h => h.replace(/\./g, "\\.")).join("|")})/[^"'<>) \\s]+`,
  "gi"
);

const BRAND_HEROES_DIR = path.resolve(process.cwd(), "public", "brand-heroes");

const localFileCache = new Map<string, boolean>();

// T-H1: Observability for the image-rewrite cache. The audit reported a 0%
// hit rate — without metrics we cannot tell whether (a) no template HTML
// references the whitelisted hosts or (b) every URL is missing from disk.
const stats = {
  scans: 0,
  matches: 0,
  rewritten: 0,
  missingLocal: 0,
};

function clearLocalFileCache(): void {
  localFileCache.clear();
  stats.scans = 0;
  stats.matches = 0;
  stats.rewritten = 0;
  stats.missingLocal = 0;
}

export function getImageRewriterStats() {
  return { ...stats, cacheSize: localFileCache.size };
}

/** Deterministic local filename for any third-party image URL. */
export function mapToLocalFilename(originalUrl: string): string {
  const hash = crypto.createHash("sha1").update(originalUrl).digest("hex").slice(0, 16);
  const cleanUrl = originalUrl.split("?")[0].split("#")[0];
  const m = cleanUrl.match(/\.([a-zA-Z0-9]{2,5})$/);
  const ext = m ? m[1].toLowerCase() : "jpg";
  return `${hash}.${ext}`;
}

function localFileExists(filename: string): boolean {
  if (localFileCache.has(filename)) return localFileCache.get(filename)!;
  const exists = fs.existsSync(path.join(BRAND_HEROES_DIR, filename));
  localFileCache.set(filename, exists);
  return exists;
}

function resolveImageHost(sendingDomain?: string | null): string {
  if (sendingDomain && sendingDomain.trim()) {
    return `https://${sendingDomain.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  }
  if (process.env.IMAGE_HOST) {
    return process.env.IMAGE_HOST.replace(/\/+$/, "");
  }
  return "https://play-777-now.com";
}

/**
 * Rewrite all whitelisted third-party image URLs in `html` to point at the
 * local /brand-heroes/{file} on `sendingDomain`. URLs whose local file is
 * missing are left untouched (fallback to original third-party host).
 */
export function rewriteImageHosts(html: string, sendingDomain?: string | null): string {
  if (!html) return html;
  stats.scans++;
  const host = resolveImageHost(sendingDomain);
  return html.replace(HOST_REGEX, (originalUrl) => {
    stats.matches++;
    const filename = mapToLocalFilename(originalUrl);
    if (!localFileExists(filename)) {
      stats.missingLocal++;
      // First miss for a given file: warn so ops can mirror it.
      if (stats.missingLocal % 100 === 1) {
        console.warn(`[image-rewriter] local mirror missing for ${originalUrl} (sha=${filename}) — falling back to third-party host`);
      }
      return originalUrl;
    }
    stats.rewritten++;
    return `${host}/brand-heroes/${filename}`;
  });
}

export const __testing = {
  REWRITABLE_HOSTS,
  HOST_REGEX,
  BRAND_HEROES_DIR,
  clearLocalFileCache,
};
