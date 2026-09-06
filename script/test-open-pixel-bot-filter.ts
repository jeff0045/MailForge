/**
 * Regression test for shared/bot-detection.ts.
 *
 * Locks in the three-class taxonomy (human / machine / bot) introduced
 * 2026-05-16 to fix the open-rate audit where the previous binary
 * classifier reported `humans=0` on every provider because every Gmail
 * Image Proxy hit (legitimate user prefetch) was lumped with Proofpoint
 * scanners.
 *
 * Test fails if anyone:
 *   - Reverts to a binary classifier (machine class missing → human=0)
 *   - Drops a known bot signature (security scanners leak through)
 *   - Marks a real Gmail/Outlook/Apple Mail UA as "bot" (would hide
 *     real engagement and skew cost-vs-engagement routing decisions)
 */
import { classifyOpenSource, isBotOpenLegacy } from "../shared/bot-detection";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function expect(label: string, ua: string, want: "human" | "machine" | "bot") {
  const got = classifyOpenSource(ua);
  if (got === want) {
    pass++;
    console.log(`PASS  [${want}] ${label}`);
  } else {
    fail++;
    failures.push(`FAIL  ${label}\n      ua=${JSON.stringify(ua)}\n      want=${want}  got=${got}`);
    console.error(failures[failures.length - 1]);
  }
}

// --- BOT class: must be dropped from all engagement metrics ---
expect("empty UA → bot", "", "bot");
expect("whitespace UA → bot", "   ", "bot");
expect("Proofpoint scanner", "Mozilla/5.0 (compatible; ProofpointURLDefenseBot/1.0)", "bot");
expect("Mimecast scanner", "Mimecast Email Security", "bot");
expect("Barracuda scanner", "Barracuda-Sentinel", "bot");
expect("FireEye scanner", "FireEye ETP Inspector", "bot");
expect("Sophos scanner", "Sophos Email Appliance", "bot");
expect("Forcepoint scanner", "Forcepoint Email Security 8.5", "bot");
expect("Symantec scanner", "Symantec Email Security.cloud", "bot");
expect("MessageLabs", "MessageLabs", "bot");
expect("TrendMicro", "TrendMicro Hosted Email Security", "bot");
expect("Cisco ESA", "Cisco IronPort ESA", "bot");
expect("curl probe", "curl/8.4.0", "bot");
expect("python-requests", "python-requests/2.31.0", "bot");
expect("Go http", "Go-http-client/1.1", "bot");
expect("node-fetch", "node-fetch/3.3.0", "bot");
expect("axios", "axios/1.6.0", "bot");
expect("okhttp", "okhttp/4.10.0", "bot");
expect("generic 'crawler' substring", "ACMECrawler/2.0 (+http://acme.test)", "bot");
expect("generic 'spider' substring", "BadSpider/1.0", "bot");
expect("generic 'scanner' substring", "vulnscanner/1.0", "bot");
expect("Googlebot (search bot, not mail)", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://google.com/bot.html)", "bot");
expect("facebookexternalhit", "facebookexternalhit/1.1", "bot");
expect("LinkedInBot", "LinkedInBot/1.0", "bot");
expect("Slackbot", "Slackbot-LinkExpanding 1.0", "bot");

// --- MACHINE class: legitimate prefetch on behalf of a real recipient.
//     Counts toward DELIVERY confirmation but NOT engagement. The bug
//     before this fix: these were lumped into "bot" so engagement reads
//     of every Gmail recipient evaporated.
expect("Gmail Image Proxy (forward-slash)", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) GoogleImageProxy", "machine");
expect("Gmail Image Proxy (legacy)", "Mozilla/4.0 (compatible; Gmail Image Proxy)", "machine");
expect("AppEngine Google", "AppEngine-Google; (+http://code.google.com/appengine; appid: s~mailfetch)", "machine");
expect("Yahoo Mail Proxy", "YahooMailProxy", "machine");
expect("Yahoo Cache System", "YahooCacheSystem/1.0", "machine");
expect("Outlook Image", "Outlook-iOS-Android Image Loader", "machine");
expect("Bing preview", "Mozilla/5.0 (compatible; bingpreview/1.0b)", "machine");

// --- HUMAN class: real browser/native mail UAs. Must NOT be marked bot.
expect("Chrome 121 macOS", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36", "human");
expect("Firefox 122 Linux", "Mozilla/5.0 (X11; Linux x86_64; rv:122.0) Gecko/20100101 Firefox/122.0", "human");
expect("Safari iPhone 17", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1", "human");
expect("Outlook 365 Windows native", "Microsoft Outlook 16.0", "human");
expect("Apple Mail macOS native", "Mail/3445.100.34 CFNetwork/1410.0.3 Darwin/22.6.0", "human");
expect("Edge 121 Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0", "human");
expect("Thunderbird 115", "Mozilla/5.0 (X11; Linux x86_64; rv:102.0) Gecko/20100101 Thunderbird/115.6.0", "human");
expect("Android Gmail native client UA", "GMobileMail/2024.01.10", "human");

// Architect callout 2026-05-16: precedence under overlap. A UA can match
// BOTH a MACHINE pattern (legitimate prefetch) and a generic BOT pattern
// (e.g. /bot/i). MACHINE must win — otherwise every Gmail Image Proxy
// stamped with a "bot" substring (some Google infrastructure UAs include
// "Bot" in their string) gets dropped from delivery confirmation too.
expect("MACHINE wins when both machine+bot substrings present (GoogleImageProxy + Bot)", "Mozilla/5.0 GoogleImageProxy/SomeInternalBot/1.0", "machine");
expect("MACHINE wins for AppEngine UA that contains 'bot'-ish token", "AppEngine-Google; (+http://example.com/bot)", "machine");
expect("Yahoo proxy mentioning 'crawler' in version string", "YahooMailProxy CrawlerCompat/2.0", "machine");
expect("Outlook Image Loader containing the word 'spider'", "Outlook-iOS-Android Image Loader Spider-Compat", "machine");

// Back-compat shim — must keep flagging machine+bot as isBot=true so the
// 1000+ dashboards that filter `meta->>'isBot'!='true'` don't regress.
function assertLegacy(label: string, source: "human" | "machine" | "bot", want: boolean) {
  const got = isBotOpenLegacy(source);
  if (got === want) {
    pass++;
    console.log(`PASS  [legacy(${source})=${want}] ${label}`);
  } else {
    fail++;
    failures.push(`FAIL  legacy shim broken: ${label}: source=${source} got=${got} want=${want}`);
    console.error(failures[failures.length - 1]);
  }
}
assertLegacy("human → not bot", "human", false);
assertLegacy("machine → bot (back-compat)", "machine", true);
assertLegacy("bot → bot", "bot", true);

console.log(`\n${pass} pass, ${fail} fail`);
if (fail > 0) {
  console.error("\nFailures:");
  failures.forEach(f => console.error(f));
  process.exit(1);
}
process.exit(0);
