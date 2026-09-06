// Display-time hero-image URL rewrite.
//
// Brain bakes hero image URLs as plain HTTP on a raw IP:port
// (e.g. http://51.255.201.106:5077/hero-images/composed/<id>.webp) into the
// stored email HTML. The admin Promotions Feed renders that HTML inside an
// HTTPS <iframe srcDoc>, so the browser mixed-content-blocks the insecure image
// and it shows as broken. The permanent fix is to serve the image service over
// HTTPS on a real hostname (nginx + TLS) and have Brain emit that URL. This
// helper covers the gap for HISTORICAL rows already persisted with the http
// URL: at display time it swaps the insecure origin for the HTTPS host so the
// preview renders. Same path is preserved (the HTTPS host serves the identical
// /hero-images/... tree), so it's a pure origin swap.
//
// Inert by default: returns the HTML unchanged unless HERO_IMAGE_HTTPS_BASE is
// set. This keeps the change a no-op until the HTTPS image host is live, so it
// can ship ahead of the OVH/Brain infra without risk.

const DEFAULT_INSECURE_ORIGIN = "http://51.255.201.106:5077";

let warnedNonHttps = false;

export function rewriteHeroImageUrls(html: string | null): string | null {
  if (!html) return html;
  const secureBase = process.env.HERO_IMAGE_HTTPS_BASE?.trim();
  if (!secureBase) return html;
  if (!secureBase.startsWith("https://") && !warnedNonHttps) {
    warnedNonHttps = true;
    console.warn(
      `[hero-image-rewrite] HERO_IMAGE_HTTPS_BASE is set to a non-https value (${secureBase}); ` +
        `the rewrite won't resolve the mixed-content block. Use an https:// origin.`,
    );
  }
  const insecureOrigin =
    process.env.HERO_IMAGE_INSECURE_ORIGIN?.trim() || DEFAULT_INSECURE_ORIGIN;
  const base = secureBase.replace(/\/+$/, "");
  // Literal global replace via split/join — no regex escaping pitfalls.
  return html.split(insecureOrigin).join(base);
}
