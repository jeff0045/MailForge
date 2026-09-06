// Guard: display-time hero-image URL rewrite for the Promotions Feed.
//
// Locks in:
//  [A] inert by default (no HERO_IMAGE_HTTPS_BASE → HTML unchanged)
//  [B] swaps the insecure http://IP:5077 origin for the HTTPS host when set
//  [C] null/empty bodies pass through untouched
//  [D] trailing slash on the base is normalized (no double slash)
//  [E] the insecure origin is overridable via env
//  [F] the /api/promotions/:id handler runs htmlBody + textBody through it

import { readFileSync } from "node:fs";
import { rewriteHeroImageUrls } from "../server/utils/hero-image-rewrite";

let failed = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failed++;
};

const INSECURE = "http://51.255.201.106:5077/hero-images/composed/x.webp";
const HTML = `<img src="${INSECURE}"><p>hi</p><img src="${INSECURE}">`;

console.log("[A] inert by default");
delete process.env.HERO_IMAGE_HTTPS_BASE;
delete process.env.HERO_IMAGE_INSECURE_ORIGIN;
ok(rewriteHeroImageUrls(HTML) === HTML, "HTML unchanged when HERO_IMAGE_HTTPS_BASE unset");

console.log("[B] rewrites insecure origin → HTTPS host");
process.env.HERO_IMAGE_HTTPS_BASE = "https://images.play-777-now.com";
const out = rewriteHeroImageUrls(HTML)!;
ok(!out.includes("http://51.255.201.106:5077"), "no insecure origin remains");
ok(
  (out.match(/https:\/\/images\.play-777-now\.com\/hero-images\/composed\/x\.webp/g) || []).length === 2,
  "both occurrences rewritten, path preserved",
);

console.log("[C] null/empty pass through");
ok(rewriteHeroImageUrls(null) === null, "null → null");
ok(rewriteHeroImageUrls("") === "", "empty → empty");

console.log("[D] trailing slash normalized");
process.env.HERO_IMAGE_HTTPS_BASE = "https://images.play-777-now.com/";
ok(!rewriteHeroImageUrls(HTML)!.includes("777-now.com//"), "no double slash with trailing-slash base");

console.log("[E] insecure origin overridable");
process.env.HERO_IMAGE_HTTPS_BASE = "https://img.example.com";
process.env.HERO_IMAGE_INSECURE_ORIGIN = "http://10.0.0.1:9000";
ok(
  rewriteHeroImageUrls(`<img src="http://10.0.0.1:9000/a.png">`) === `<img src="https://img.example.com/a.png">`,
  "custom insecure origin rewritten",
);

console.log("[F] handler wires htmlBody + textBody through the rewrite");
const routes = readFileSync("server/routes.ts", "utf8");
const idx = routes.indexOf('app.get("/api/promotions/:id"');
const slice = routes.slice(idx, idx + 1200);
ok(slice.includes("rewriteHeroImageUrls(row.htmlBody)"), "htmlBody passed through rewrite");
ok(slice.includes("rewriteHeroImageUrls(row.textBody)"), "textBody passed through rewrite");

console.log("[G] outgoing send path (injectTracking) runs the rewrite");
const tracking = readFileSync("server/services/email-tracking.ts", "utf8");
ok(
  /import\s*\{\s*rewriteHeroImageUrls\s*\}\s*from\s*["']\.\.\/utils\/hero-image-rewrite["']/.test(tracking),
  "email-tracking imports rewriteHeroImageUrls",
);
const inj = tracking.indexOf("export function injectTracking");
ok(inj !== -1 && tracking.slice(inj, inj + 1600).includes("rewriteHeroImageUrls("), "injectTracking calls rewriteHeroImageUrls");

if (failed) {
  console.error(`\nFAIL: hero-image-rewrite (${failed} assertion(s) failed).`);
  process.exit(1);
}
console.log("\nPASS: hero-image rewrite is inert-by-default and origin-swaps correctly.");
