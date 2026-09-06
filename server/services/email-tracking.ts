import { rewriteImageHosts } from "./image-rewriter";
import { rewriteHeroImageUrls } from "../utils/hero-image-rewrite";

/**
 * Email Tracking Utilities
 *
 * Provides helper functions for generating tracking URLs and embedding
 * tracking pixels in email content.
 *
 * Per-brand tracking hosts (Sprint 2 — Tracking Realignment):
 * Tracking links should match the From: domain to avoid Gmail spam filtering
 * caused by domain misalignment. Callers pass either a `brand` (whose
 * `trackingDomain` column is used when set) or a raw `trackingHost`
 * override; both are propagated through pixel + click URL generation.
 *
 * Backward compatibility: when no host is supplied, behaviour is identical
 * to the pre-Sprint-2 implementation (uses APP_BASE_URL).
 */

export function getDefaultAppBaseUrl(): string {
  if (process.env.APP_BASE_URL) {
    return process.env.APP_BASE_URL;
  }
  if (process.env.REPLIT_DEPLOYMENT_URL) {
    return process.env.REPLIT_DEPLOYMENT_URL;
  }
  if (process.env.REPL_SLUG && process.env.REPL_OWNER) {
    return `https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.repl.co`;
  }
  return "https://admin.play-777-now.com";
}

/**
 * Brand subset accepted by tracking helpers. Decoupled from `Brand` so
 * callers can pass partial / mocked data and so this module stays free of
 * a circular dependency on `@shared/schema`.
 */
export interface TrackingBrandLike {
  trackingDomain?: string | null;
}

export interface TrackingHostOptions {
  brand?: TrackingBrandLike | null;
  trackingHost?: string | null;
  /**
   * The burner sending domain that will deliver this message (e.g.
   * "canada777.online"). Used by the hero-image rewriter to align image
   * origin with the From: domain. Optional — when omitted, image rewriting
   * falls back to IMAGE_HOST env var, then to play-777-now.com.
   */
  sendingDomain?: string | null;
}

/**
 * Resolve the tracking host for a given context.
 * Priority:
 *   1. explicit `trackingHost` override
 *   2. `t.<sendingDomain>` convention (per-burner alignment) — keeps the
 *      tracking pixel on the same registered domain as the From: address,
 *      eliminating the cross-domain alignment mismatch that triggers spam
 *      heuristics on Gmail/Yahoo/United Internet.
 *   3. brand.trackingDomain (per-brand custom CNAME)
 *   4. APP_BASE_URL (default fallback)
 *
 * Always returns a fully-qualified URL with scheme. Bare hostnames are
 * auto-prefixed with `https://`.
 */
export function resolveTrackingHost(opts?: TrackingHostOptions | null): string {
  if (opts?.trackingHost) return normalizeHost(opts.trackingHost);
  const sending = opts?.sendingDomain?.trim();
  if (sending) {
    const bare = sending.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
    if (bare && !bare.startsWith("t.")) return `https://t.${bare}`;
    if (bare) return `https://${bare}`;
  }
  const brandHost = opts?.brand?.trackingDomain;
  if (brandHost && brandHost.trim()) return normalizeHost(brandHost.trim());
  return getDefaultAppBaseUrl();
}

function normalizeHost(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export interface TrackingParams {
  contactId: number;
  campaignId?: number;
}

/**
 * Generate a tracking pixel URL for email opens
 * Embed this in emails: <img src="..." width="1" height="1" style="display:none">
 */
export function getTrackingPixelUrl(params: TrackingParams, hostOpts?: TrackingHostOptions): string {
  const url = new URL("/api/pixel.gif", resolveTrackingHost(hostOpts));
  url.searchParams.set("uid", params.contactId.toString());
  if (params.campaignId) {
    url.searchParams.set("cid", params.campaignId.toString());
  }
  return url.toString();
}

/**
 * Generate a click tracking URL that redirects to the target
 * Use this to wrap links in emails
 */
export function getClickTrackingUrl(params: TrackingParams, targetUrl: string, hostOpts?: TrackingHostOptions): string {
  const url = new URL("/api/click", resolveTrackingHost(hostOpts));
  url.searchParams.set("uid", params.contactId.toString());
  if (params.campaignId) {
    url.searchParams.set("cid", params.campaignId.toString());
  }
  url.searchParams.set("url", targetUrl);
  return url.toString();
}

/**
 * Generate the HTML for tracking pixels
 * Uses multiple redundant techniques for maximum open tracking coverage:
 * 1. Primary: standard 1x1 transparent GIF (works in most clients)
 * 2. Secondary: div with background-image (catches clients that block <img> but render CSS)
 * 3. Tertiary: second img with different cache-bust params for clients that cache-block first
 */
export function getTrackingPixelHtml(params: TrackingParams, hostOpts?: TrackingHostOptions): string {
  const pixelUrl = getTrackingPixelUrl(params, hostOpts);
  const cacheBust = `&t=${Date.now()}`;
  const pixelUrl2 = pixelUrl + cacheBust;
  return `<img src="${pixelUrl}" width="1" height="1" alt="" border="0" style="height:1px!important;width:1px!important;border-width:0!important;margin-top:0!important;margin-bottom:0!important;margin-right:0!important;margin-left:0!important;padding-top:0!important;padding-bottom:0!important;padding-right:0!important;padding-left:0!important;display:block!important;line-height:1px!important;font-size:1px!important;" /><div style="display:none;font-size:1px;color:transparent;max-height:0;overflow:hidden;"><img src="${pixelUrl2}" width="1" height="1" alt="" border="0" /></div>`;
}

/**
 * Strip Brain's tracking pixel from HTML so only MailForge's pixel remains.
 * Brain embeds: <img src="...admin.play-777-now.com/api/t/o/..." ...>
 */
function stripBrainPixel(html: string): string {
  return html.replace(
    /<img\s+[^>]*src=["'][^"']*\/api\/t\/o\/[^"']*["'][^>]*\/?>/gi,
    ""
  );
}

/**
 * Check if a URL is Brain's click tracker.
 * Brain wraps links as: admin.play-777-now.com/api/t/c/{trackingId}
 */
const BRAIN_TRACKER_DOMAINS = [
  "admin.play-777-now.com",
  "admin.newyorkslot.com",
  "admin.american777slots.com",
  "142.44.211.13",
];

function isBrainClickTracker(href: string): boolean {
  if (!/\/api\/t\/c\//i.test(href)) return false;
  try {
    const url = new URL(href);
    return BRAIN_TRACKER_DOMAINS.some(d => url.hostname === d || url.hostname.endsWith(`.${d}`));
  } catch {
    return /\/api\/t\/c\//i.test(href);
  }
}

/**
 * T-B1: Rewrite an unsubscribe URL so its host matches the From: domain.
 * Gmail/Yahoo bulk-sender rules require List-Unsubscribe URLs to be on the
 * same registered domain as the From: address. A misaligned host (e.g.
 * admin.play-777-now.com on a noreply@canada777.online From) is a major
 * deliverability/spam-foldering signal.
 *
 * Strategy: replace the URL host with `t.<sendingDomain>`, preserve path +
 * query so the unsubscribe token still validates server-side.
 *
 * Returns the original URL unchanged if no sendingDomain is provided
 * (caller should always supply one in production).
 */
export function rewriteUnsubscribeHost(url: string, sendingDomain?: string | null): string {
  if (!sendingDomain) return url;
  const bare = sendingDomain.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (!bare) return url;
  const targetHost = bare.startsWith("t.") ? bare : `t.${bare}`;
  try {
    const parsed = new URL(url);
    parsed.protocol = "https:";
    parsed.host = targetHost;
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Inject tracking into email HTML content:
 * 1. Strip Brain's tracking pixel (MailForge pixel replaces it — avoids duplicate pixel problem)
 * 2. Add MailForge tracking pixel before closing </body> tag
 * 3. Rewrite links through MailForge click tracker, but unwrap Brain's click
 *    tracker to go direct to the final destination (avoids double-redirect)
 * 4. Rewrite unsubscribe links to t.<sendingDomain> so body unsubscribe
 *    URLs align with From: domain (T-B1).
 *
 * `hostOpts` controls which tracking host is used for the inserted pixel +
 * rewritten click URLs. When omitted, falls back to APP_BASE_URL.
 */
/**
 * T-H2: Compute a SHA-256 hash of the post-injection HTML. Used by callers
 * to persist a sample for forensics without storing the full payload. The
 * hash alone lets us answer "did the same HTML go to two recipients?"
 * after the fact.
 */
export function computeFinalHtmlSha256(html: string): string {
  // require() avoids a top-of-file import chain that pulls Node-only types
  // into modules consumed by the frontend.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require("crypto");
  return crypto.createHash("sha256").update(html, "utf8").digest("hex");
}

export function injectTracking(html: string, params: TrackingParams, hostOpts?: TrackingHostOptions): string {
  let result = html;

  // 0. Rewrite third-party hero image hosts (big-b0nus.com, githubusercontent)
  //    to local copies served from the burner sending domain. Aligns image
  //    origin with From: domain — major Gmail/Outlook deliverability signal.
  //    Falls back to leaving the original URL untouched when the local file
  //    is missing, so this can never produce a broken <img>.
  result = rewriteImageHosts(result, hostOpts?.sendingDomain);

  // 0b. Swap the legacy insecure hero origin (plain http on a bare IP:port,
  //     baked in by Brain) to the HTTPS image host. Inert unless
  //     HERO_IMAGE_HTTPS_BASE is set. Removes the bare-IP/insecure-http
  //     spam signal and fixes the broken hero in Outlook/strict clients.
  result = rewriteHeroImageUrls(result) ?? result;

  // 1. Strip Brain's tracking pixel — MailForge's pixel + SES/Mailgun webhooks
  //    provide complete open coverage; keeping both causes 76% data loss for Brain
  result = stripBrainPixel(result);

  // 2. Add MailForge tracking pixel before </body> or at end of content
  const trackingPixel = getTrackingPixelHtml(params, hostOpts);
  if (result.toLowerCase().includes("</body>")) {
    result = result.replace(/(<\/body>)/i, `${trackingPixel}$1`);
  } else {
    result += trackingPixel;
  }

  // 3. Rewrite links — for Brain click-tracked URLs, unwrap to final destination
  //    so users get a single redirect (MailForge → final URL) instead of
  //    double redirect (MailForge → Brain → final URL) which drops 85% of clicks
  result = result.replace(
    /<a\s+([^>]*?)href=["']([^"']+)["']([^>]*)>/gi,
    (match, before, href, after) => {
      if (
        href.startsWith("mailto:") ||
        href.startsWith("tel:") ||
        href.startsWith("#") ||
        href.includes("{{unsubscribe_link}}")
      ) {
        return match;
      }

      // T-B1: unsubscribe links must align to t.<sendingDomain> instead of
      // being click-tracked (Gmail penalizes click-tracked unsubscribe).
      if (href.includes("unsubscribe")) {
        const aligned = rewriteUnsubscribeHost(href, hostOpts?.sendingDomain);
        if (aligned === href) return match;
        return `<a ${before}href="${aligned}"${after}>`;
      }

      let targetUrl = href;

      if (isBrainClickTracker(href)) {
        try {
          const parsed = new URL(href);
          const redirectTarget = parsed.searchParams.get("url") || parsed.searchParams.get("r");
          if (redirectTarget) {
            targetUrl = redirectTarget;
          }
        } catch (e) { console.warn(`[email-tracking] redirect_url_parse_failed href=${href}: ${e instanceof Error ? e.message : e}`); }
      }

      const trackedUrl = getClickTrackingUrl(params, targetUrl, hostOpts);
      return `<a ${before}href="${trackedUrl}"${after}>`;
    }
  );

  return result;
}

/**
 * Get tracking status for display
 */
export function getTrackingInfo(): {
  baseUrl: string;
  pixelEndpoint: string;
  clickEndpoint: string;
  examplePixel: string;
  exampleClick: string;
} {
  const base = getDefaultAppBaseUrl();
  return {
    baseUrl: base,
    pixelEndpoint: `${base}/api/pixel.gif`,
    clickEndpoint: `${base}/api/click`,
    examplePixel: `<img src="${base}/api/pixel.gif?uid={{contact_id}}&cid={{campaign_id}}" width="1" height="1">`,
    exampleClick: `${base}/api/click?uid={{contact_id}}&cid={{campaign_id}}&url={{encoded_target_url}}`,
  };
}
