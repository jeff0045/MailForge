#!/usr/bin/env tsx
/**
 * T-OVH-52 (SPF subset): For each sending domain in DB, fetch its SPF
 * record and verify EVERY OVH (smtp/tier=3) IP is authorized — directly
 * via `ip4:` or transitively via `include:` / `a` / `mx`.
 *
 * Why this matters: a domain whose SPF doesn't list a sending IP will
 * Spamhaus-tag every message that IP sends as that domain. SPF is one
 * of three pillars (SPF/DKIM/DMARC) Gmail+Outlook hard-gate on.
 *
 * What this script does NOT do:
 *   - Modify DNS records (Cloudflare write is a separate task).
 *   - DKIM rotation (T-OVH-52 deferred subset).
 *   - DMARC ingest (separate, dmarc-reports.ts already exists).
 *
 * Output: per-domain status + actionable diff "your SPF is missing X.X.X.X".
 *
 * Run:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-spf-ovh.ts
 */
import dns from "dns";
import { promisify } from "util";
import { db } from "../server/db";
import { nodes, sendingDomains } from "../shared/schema";
import { eq } from "drizzle-orm";

const resolveTxt = promisify(dns.resolveTxt);
const resolve4 = promisify(dns.resolve4);
const resolveMx = promisify(dns.resolveMx);

interface SpfCheck {
  domain: string;
  spfRecord: string | null;
  authorizedIps: Set<string>;
  missingIps: string[];
  syntaxIssues: string[];
  status: "ok" | "missing-ips" | "no-spf" | "syntax" | "error";
  detail: string;
}

const MAX_INCLUDE_DEPTH = 8; // RFC 7208 limits SPF lookups to 10
const visited = new Set<string>();

async function fetchSpfTxt(domain: string): Promise<string | null> {
  try {
    const records = await resolveTxt(domain);
    for (const chunks of records) {
      const joined = chunks.join("");
      if (/^v=spf1\b/i.test(joined)) return joined;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Recursively expand an SPF record into the set of IPv4 addresses it
 * authorizes. Honors ip4:, a, mx, include:, and redirect=. Does NOT
 * follow exists: or ptr (rare and ptr is deprecated for sending).
 */
async function expandSpf(domain: string, depth: number, syntaxOut: string[]): Promise<Set<string>> {
  const ips = new Set<string>();
  if (depth > MAX_INCLUDE_DEPTH) {
    syntaxOut.push(`Include depth >${MAX_INCLUDE_DEPTH} reached at ${domain} (RFC 7208 limit is 10 lookups)`);
    return ips;
  }
  const key = `${domain}:${depth}`;
  if (visited.has(key)) return ips;
  visited.add(key);

  const spf = await fetchSpfTxt(domain);
  if (!spf) return ips;

  const tokens = spf.split(/\s+/).slice(1); // drop "v=spf1"
  for (const tokRaw of tokens) {
    const tok = tokRaw.replace(/^[+~?-]/, ""); // strip qualifier
    if (/^all$/i.test(tok)) continue;

    if (/^ip4:/i.test(tok)) {
      const v = tok.slice(4);
      if (v.includes("/")) {
        // CIDR — record block; per-IP membership tested in caller for now we
        // just record the literal "x.x.x.x/y" so caller can match its IP.
        ips.add(v);
      } else {
        ips.add(v);
      }
      continue;
    }
    if (/^ip6:/i.test(tok)) continue; // out of scope (we run IPv4)

    if (/^a$/i.test(tok) || /^a:/i.test(tok)) {
      const target = tok.includes(":") ? tok.split(":")[1] : domain;
      try { (await resolve4(target)).forEach(ip => ips.add(ip)); } catch { /* ignore */ }
      continue;
    }
    if (/^mx$/i.test(tok) || /^mx:/i.test(tok)) {
      const target = tok.includes(":") ? tok.split(":")[1] : domain;
      try {
        const mx = await resolveMx(target);
        for (const m of mx) {
          try { (await resolve4(m.exchange)).forEach(ip => ips.add(ip)); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      continue;
    }
    if (/^include:/i.test(tok)) {
      const target = tok.slice(8);
      const sub = await expandSpf(target, depth + 1, syntaxOut);
      sub.forEach(ip => ips.add(ip));
      continue;
    }
    if (/^redirect=/i.test(tok)) {
      const target = tok.slice(9);
      const sub = await expandSpf(target, depth + 1, syntaxOut);
      sub.forEach(ip => ips.add(ip));
      continue;
    }
    if (/^exp=/i.test(tok)) continue;
    syntaxOut.push(`Unknown mechanism in SPF for ${domain}: ${tok}`);
  }
  return ips;
}

/**
 * Check whether a single IP is authorized by an SPF set that may contain
 * literal IPs and CIDR blocks.
 */
function ipIsAuthorized(ip: string, authorized: Set<string>): boolean {
  if (authorized.has(ip)) return true;
  // CIDR membership for /16-/32 only (cheap; covers OVH's typical /29 etc).
  for (const entry of authorized) {
    if (!entry.includes("/")) continue;
    const [block, bitsStr] = entry.split("/");
    const bits = parseInt(bitsStr, 10);
    if (!Number.isFinite(bits) || bits < 1 || bits > 32) continue;
    const toInt = (s: string) => s.split(".").reduce((a, o) => (a << 8) + parseInt(o, 10), 0) >>> 0;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if ((toInt(ip) & mask) === (toInt(block) & mask)) return true;
  }
  return false;
}

/**
 * REALITY CHECK (verified 2026-05-09): same as in check-ptr-ovh.ts.
 * Nodes with host=127.0.0.1 use the postfix relay on the VPS. The
 * effective outbound IP set is the union of the postfix `mynetworks`
 * IPs (verified live) and any node host that is itself a public IP.
 */
const OVH_RELAY_OUTBOUND_IPS = [
  "142.44.211.13",
  "51.161.42.204", "51.161.42.205", "51.161.42.207", "51.161.42.210",
  "51.79.35.182", "51.79.35.183", "51.79.35.184", "51.79.45.18",
  "51.255.201.106",
];

async function main() {
  const ovhNodes = await db.select().from(nodes).where(eq(nodes.type, "smtp"));
  const ovhIps: string[] = [...OVH_RELAY_OUTBOUND_IPS]; // overlay
  for (const n of ovhNodes) {
    if (!n.host || n.host === "127.0.0.1") continue;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(n.host)) {
      ovhIps.push(n.host);
    } else {
      try { (await resolve4(n.host)).forEach(ip => ovhIps.push(ip)); } catch { /* ignore */ }
    }
  }
  const uniqueOvhIps = Array.from(new Set(ovhIps));
  console.log(`\nT-OVH-52 SPF check — ${ovhNodes.length} OVH node(s) → ${uniqueOvhIps.length} unique IP(s)`);
  console.log(`  OVH IPs: ${uniqueOvhIps.join(", ") || "(none)"}\n`);

  const domains = await db.select().from(sendingDomains);
  if (domains.length === 0) {
    console.log("No sending domains found. Exiting.");
    process.exit(0);
  }

  const checks: SpfCheck[] = [];
  for (const d of domains) {
    visited.clear();
    const syntax: string[] = [];
    const spf = await fetchSpfTxt(d.domain);
    if (!spf) {
      checks.push({
        domain: d.domain,
        spfRecord: null,
        authorizedIps: new Set(),
        missingIps: uniqueOvhIps.slice(),
        syntaxIssues: [],
        status: "no-spf",
        detail: "No SPF record found at apex",
      });
      continue;
    }
    const authorized = await expandSpf(d.domain, 0, syntax);
    const missing = uniqueOvhIps.filter(ip => !ipIsAuthorized(ip, authorized));
    let status: SpfCheck["status"] = "ok";
    if (syntax.length > 0) status = "syntax";
    if (missing.length > 0) status = "missing-ips";
    checks.push({
      domain: d.domain,
      spfRecord: spf,
      authorizedIps: authorized,
      missingIps: missing,
      syntaxIssues: syntax,
      status,
      detail: status === "ok" ? `All ${uniqueOvhIps.length} OVH IP(s) authorized` :
              status === "missing-ips" ? `${missing.length} OVH IP(s) NOT in SPF` :
              status === "syntax" ? syntax.join("; ") : "",
    });
  }

  // Print grouped by status — most actionable first
  for (const status of ["no-spf", "missing-ips", "syntax", "ok", "error"] as const) {
    const group = checks.filter(c => c.status === status);
    if (group.length === 0) continue;
    const header = {
      "no-spf":      "NO SPF RECORD — domain has zero SPF protection (highest priority)",
      "missing-ips": "MISSING IPs — SPF exists but doesn't authorize all OVH IPs",
      "syntax":      "SYNTAX ISSUES — SPF parses but has unknown mechanisms",
      "ok":          "OK — all OVH IPs authorized",
      "error":       "ERROR — lookup failed",
    }[status];
    console.log(`[${status.toUpperCase()}] ${header}`);
    for (const c of group) {
      console.log(`  ${c.domain.padEnd(38)} ${c.detail}`);
      if (c.missingIps.length > 0) {
        console.log(`    missing: ${c.missingIps.join(" ")}`);
      }
    }
    console.log("");
  }

  const summary = {
    ok: checks.filter(c => c.status === "ok").length,
    missingIps: checks.filter(c => c.status === "missing-ips").length,
    noSpf: checks.filter(c => c.status === "no-spf").length,
    syntax: checks.filter(c => c.status === "syntax").length,
  };
  console.log(`Summary: ${summary.ok} ok, ${summary.missingIps} missing-ips, ${summary.noSpf} no-spf, ${summary.syntax} syntax`);

  // Actionable: Cloudflare TXT-record additions
  const needsAction = checks.filter(c => c.status === "missing-ips" || c.status === "no-spf");
  if (needsAction.length > 0) {
    console.log(`\nAction items (Cloudflare DNS → TXT records):`);
    for (const c of needsAction) {
      if (c.status === "no-spf") {
        const ips = uniqueOvhIps.map(ip => `ip4:${ip}`).join(" ");
        console.log(`  - ${c.domain}   create TXT @  =>  "v=spf1 ${ips} include:_spf.google.com -all"`);
      } else {
        console.log(`  - ${c.domain}   add to existing SPF:   ${c.missingIps.map(ip => `ip4:${ip}`).join(" ")}`);
        console.log(`      current: ${c.spfRecord}`);
      }
    }
    console.log(`\nNote: SPF records have a 10-DNS-lookup limit (RFC 7208). Prefer ip4: over include: when adding many IPs.`);
  }

  process.exit((summary.missingIps + summary.noSpf) > 0 ? 1 : 0);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(2);
});
