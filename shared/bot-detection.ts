/**
 * Open-pixel source classifier (shared between server/routes pixel handler
 * and any future open-event normalizer).
 *
 * Three-class taxonomy — NOT the legacy binary `isBot` flag, which lumped
 * Gmail's image-proxy prefetch (real users) together with Proofpoint
 * scanners (no human ever saw the email). The legacy binary collapsed our
 * "humans opened" count to ~0% across all providers (see audit 2026-05-16).
 *
 *   "human"   — direct browser/native-mail UA; counts toward open rate.
 *   "machine" — automated image prefetch on behalf of a real recipient
 *               (Gmail Image Proxy, Apple Mail Privacy Protection,
 *                Yahoo proxy). Counts toward DELIVERY confirmation
 *                but NOT toward engagement-quality metrics.
 *   "bot"     — adversarial security scanner (Proofpoint, Mimecast,
 *               Barracuda, FireEye, etc.) or generic HTTP client
 *               (curl, python-requests, Go http). Drops entirely.
 *
 * Callers should write `meta.openType` (new) AND continue setting
 * `meta.isBot=true` for both "machine" and "bot" (back-compat — existing
 * dashboards filter `(meta->>'isBot')::text!='true'` and would otherwise
 * over-count).
 *
 * Keep this list ordered: most-specific first.
 */
export type OpenSource = "human" | "machine" | "bot";

const MACHINE_PATTERNS: RegExp[] = [
  /gmail.*image.*proxy/i,
  /googleimageproxy/i,
  /AppEngine.*Google/i,
  /YahooMailProxy/i,
  /YahooCacheSystem/i,
  /YahooSeeker/i,
  /outlook.*image/i,
  /bingpreview/i,
  /feedfetcher/i,
];

const BOT_PATTERNS: RegExp[] = [
  /barracuda/i,
  /mimecast/i,
  /proofpoint/i,
  /forcepoint/i,
  /messagelabs/i,
  /symantec/i,
  /fireeye/i,
  /trendmicro/i,
  /mcafee/i,
  /sophos/i,
  /fortinet/i,
  /cloudmark/i,
  /spamhaus/i,
  /ironport/i,
  /cisco.*esa/i,
  /^python/i,
  /^java\//i,
  /^Go-http-client/i,
  /^curl\//i,
  /^wget\//i,
  /^axios\//i,
  /^node-fetch/i,
  /^undici\//i,
  /^okhttp/i,
  /Googlebot/i,
  /Baiduspider/i,
  /facebookexternalhit/i,
  /Twitterbot/i,
  /LinkedInBot/i,
  /Slackbot/i,
  /WhatsApp/i,
  /TelegramBot/i,
  /Discordbot/i,
  // Generic substring fallbacks — these intentionally do NOT use word
  // boundaries so they catch CamelCase ids like "ACMECrawler" /
  // "vulnscanner". Ordered LAST so the more-specific MACHINE/named-bot
  // patterns above win when both could match.
  /crawler/i,
  /spider/i,
  /scanner/i,
];

export function classifyOpenSource(userAgent: string | null | undefined): OpenSource {
  if (!userAgent || userAgent.trim() === "") return "bot";
  const ua = userAgent.trim();
  if (MACHINE_PATTERNS.some(p => p.test(ua))) return "machine";
  if (BOT_PATTERNS.some(p => p.test(ua))) return "bot";
  return "human";
}

/**
 * Back-compat shim. Legacy dashboards filter on `meta->>'isBot'`. We must
 * keep flagging machine-prefetch as `isBot=true` so those dashboards do
 * not regress and start showing inflated open rates. New dashboards
 * should switch to `meta->>'openType'`.
 */
export function isBotOpenLegacy(source: OpenSource): boolean {
  return source !== "human";
}
