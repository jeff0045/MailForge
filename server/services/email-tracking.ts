/**
 * Email Tracking Utilities
 * 
 * Provides helper functions for generating tracking URLs and embedding
 * tracking pixels in email content.
 */

function getAppBaseUrl(): string {
  // Production URL can be set via environment variable
  if (process.env.APP_BASE_URL) {
    return process.env.APP_BASE_URL;
  }
  // Replit deployment URL
  if (process.env.REPLIT_DEPLOYMENT_URL) {
    return process.env.REPLIT_DEPLOYMENT_URL;
  }
  if (process.env.REPL_SLUG && process.env.REPL_OWNER) {
    return `https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.repl.co`;
  }
  // Default to production URL for OVH server
  return "https://admin.play-777-now.com";
}

const APP_BASE_URL = getAppBaseUrl();

export interface TrackingParams {
  contactId: number;
  campaignId?: number;
}

/**
 * Generate a tracking pixel URL for email opens
 * Embed this in emails: <img src="..." width="1" height="1" style="display:none">
 */
export function getTrackingPixelUrl(params: TrackingParams): string {
  const url = new URL("/api/pixel.gif", APP_BASE_URL);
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
export function getClickTrackingUrl(params: TrackingParams, targetUrl: string): string {
  const url = new URL("/api/click", APP_BASE_URL);
  url.searchParams.set("uid", params.contactId.toString());
  if (params.campaignId) {
    url.searchParams.set("cid", params.campaignId.toString());
  }
  url.searchParams.set("url", targetUrl);
  return url.toString();
}

/**
 * Generate the HTML for a tracking pixel
 */
export function getTrackingPixelHtml(params: TrackingParams): string {
  const pixelUrl = getTrackingPixelUrl(params);
  return `<img src="${pixelUrl}" width="1" height="1" alt="" style="display:none;border:0;width:1px;height:1px;" />`;
}

/**
 * Inject tracking into email HTML content:
 * 1. Add tracking pixel before closing </body> tag
 * 2. Rewrite all <a href="..."> links to go through click tracker
 */
export function injectTracking(html: string, params: TrackingParams): string {
  let result = html;
  
  // 1. Add tracking pixel before </body> or at end of content
  const trackingPixel = getTrackingPixelHtml(params);
  if (result.toLowerCase().includes("</body>")) {
    result = result.replace(/(<\/body>)/i, `${trackingPixel}$1`);
  } else {
    result += trackingPixel;
  }
  
  // 2. Rewrite links (except unsubscribe links which should go direct)
  result = result.replace(
    /<a\s+([^>]*?)href=["']([^"']+)["']([^>]*)>/gi,
    (match, before, href, after) => {
      // Skip mailto links, tel links, and unsubscribe links
      if (
        href.startsWith("mailto:") ||
        href.startsWith("tel:") ||
        href.includes("unsubscribe") ||
        href.includes("{{unsubscribe_link}}") ||
        href.startsWith("#")
      ) {
        return match;
      }
      
      const trackedUrl = getClickTrackingUrl(params, href);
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
  return {
    baseUrl: APP_BASE_URL,
    pixelEndpoint: `${APP_BASE_URL}/api/pixel.gif`,
    clickEndpoint: `${APP_BASE_URL}/api/click`,
    examplePixel: `<img src="${APP_BASE_URL}/api/pixel.gif?uid={{contact_id}}&cid={{campaign_id}}" width="1" height="1">`,
    exampleClick: `${APP_BASE_URL}/api/click?uid={{contact_id}}&cid={{campaign_id}}&url={{encoded_target_url}}`,
  };
}
