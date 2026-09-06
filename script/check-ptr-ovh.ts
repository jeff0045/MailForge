#!/usr/bin/env tsx
/**
 * G2: Per-OVH-IP PTR (reverse DNS) alignment validator.
 *
 * For each smtp/tier=3 (OVH) node in the database:
 *   1. Resolve the node's host to an IPv4 address.
 *   2. dig -x <ip>  → PTR record(s).
 *   3. Forward-resolve the PTR target → must include the original IP
 *      (FCrDNS — Forward-Confirmed reverse DNS, the gate Gmail/Outlook
 *      apply for "is this sender a real mail server").
 *   4. Compute "expected hostname" using the node naming convention
 *      (mail-ip{N}.canada777.com by default — overridable per-row via
 *      a derived helper). Compare to actual PTR.
 *
 * Output: a table per IP with status:
 *   ok       PTR set, FCrDNS verified, matches expected hostname
 *   fcrdns   PTR set + verifies, but doesn't match expected hostname
 *            (deliverable; ISPs accept; cosmetic)
 *   warn     PTR set but FCrDNS fails (forward record missing)
 *   missing  No PTR record at all (highest-priority fix at OVH panel)
 *   error    Lookup error (network / DNS server issue)
 *
 * Read-only: no DB writes, no SCP, no production side effects.
 *
 * Run:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-ptr-ovh.ts
 */
import dns from "dns";
import { promisify } from "util";
import { db } from "../server/db";
import { nodes } from "../shared/schema";
import { eq } from "drizzle-orm";

const resolve4 = promisify(dns.resolve4);
const reverse = promisify(dns.reverse);

/**
 * REALITY CHECK (verified 2026-05-09): the 9 "OVH VPS IP1-10" nodes in
 * the DB all have host=127.0.0.1 because they share a single OVH VPS
 * that exposes a postfix relay on localhost. Postfix's master.cf has
 * 8 dedicated `smtp_bind_address` services (smtp204..smtp018) PLUS the
 * default IP, but `transport_sender_domains` contains zero routing
 * entries that target them. EFFECTIVE outbound IP for every send via
 * the localhost relay is the postfix default = 142.44.211.13 (the
 * primary IP of `ens3` on the VPS). The other 8 IPs are reserved but
 * not in service. Until `transport_sender_domains` is wired (manual
 * fix), do not assume per-node IP isolation.
 *
 * The 7 "OVH VPS2" nodes correctly point at 51.255.201.106 (single
 * dedicated IP for that VPS, FCrDNS-clean to mail.pennsylvania777.com).
 *
 * This list represents the ACTUAL external-facing OVH IP space across
 * both VPS — used to overlay on the DB host field so this script
 * produces useful PTR results instead of 9× "127.0.0.1 fcrdns fail".
 */
const OVH_RELAY_OUTBOUND_IPS = [
  "142.44.211.13",   // VPS1 default (active)
  "51.161.42.204",   // VPS1 smtp204 service (reserved, not routed)
  "51.161.42.205",   // VPS1 smtp205 service (reserved, not routed)
  "51.161.42.207",   // VPS1 smtp207 service (reserved, not routed)
  "51.161.42.210",   // VPS1 smtp210 service (reserved, not routed)
  "51.79.35.182",    // VPS1 smtp182 service (reserved, not routed)
  "51.79.35.183",    // VPS1 smtp183 service (reserved, not routed)
  "51.79.35.184",    // VPS1 smtp184 service (reserved, not routed)
  "51.79.45.18",     // VPS1 smtp018 service (reserved, not routed)
  "51.255.201.106",  // VPS2 (active, FCrDNS to mail.pennsylvania777.com)
];

/**
 * Per-IP expected PTR overrides — the source of truth for what the OVH
 * reverse DNS *should* be set to, beyond the legacy mail-ipN.canada777.com
 * naming convention handled by expectedPtrFor().
 *
 * Keep in sync with the per-IP HELO map in `replit.md` ("Per-IP HELO
 * assignments") and with `script/deploy-ovh-sender-transport.sh`. When the
 * HELO of an IP changes, the PTR must follow or HELO/PTR strict-match at
 * picky receivers will downscore.
 *
 * 2026-05-09 (T-6): added the 4 newly-dedicated sending IPs. PTR change is
 * a manual step at OVH control panel → IP block → Reverse DNS (no API in
 * this region).
 */
// Source of truth lives in script/lib/ovh-expected-ptr.ts so the validator
// here and the writer in script/fix-ovh-ptr.ts can never drift apart.
import { OVH_EXPECTED_PTR_BY_IP } from "./lib/ovh-expected-ptr";

interface PtrRow {
  nodeId: number;
  name: string;
  host: string;
  ip: string | null;
  ptr: string | null;
  expectedPtr: string | null;
  fcrdnsOk: boolean;
  status: "ok" | "fcrdns" | "warn" | "missing" | "error";
  detail: string;
}

/**
 * Default expected-PTR convention: mail-ip{N}.canada777.com.
 * Derives N from the node name when it matches `mail-ip\d+` or from host
 * when host already follows the convention. Override here if your fleet
 * uses a different naming scheme.
 */
function expectedPtrFor(nodeName: string, host: string): string | null {
  const fromName = nodeName.match(/mail-ip(\d+)/i);
  if (fromName) return `mail-ip${fromName[1]}.canada777.com`;
  const fromHost = host.match(/^(mail-ip\d+\.[\w.-]+)$/i);
  if (fromHost) return fromHost[1].toLowerCase();
  return null;
}

async function checkOne(node: { id: number; name: string; host: string | null }): Promise<PtrRow> {
  const host = node.host ?? "";
  const expected = expectedPtrFor(node.name, host);
  const base: PtrRow = {
    nodeId: node.id,
    name: node.name,
    host,
    ip: null,
    ptr: null,
    expectedPtr: expected,
    fcrdnsOk: false,
    status: "error",
    detail: "",
  };
  if (!host) return { ...base, detail: "Node has no host configured" };

  // Resolve host → IP (host may already be an IPv4 literal)
  let ip: string;
  try {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      ip = host;
    } else {
      const addrs = await resolve4(host);
      ip = addrs[0];
    }
  } catch (err) {
    return { ...base, detail: `Forward A lookup failed: ${(err as Error).message}` };
  }
  base.ip = ip;

  // Per-IP expected PTR override (T-6 dedicated-IP HELO map).
  // Takes precedence over the name-based default convention because the
  // truth lives in postfix master.cf smtp_helo_name, not in the node name.
  const ipOverride = OVH_EXPECTED_PTR_BY_IP[ip];
  if (ipOverride) {
    base.expectedPtr = ipOverride;
  }

  // PTR lookup
  let ptrTargets: string[];
  try {
    ptrTargets = await reverse(ip);
  } catch (err) {
    const msg = (err as Error).message ?? "";
    if (/ENOTFOUND|ENODATA/i.test(msg)) {
      return { ...base, status: "missing", detail: `No PTR for ${ip}` };
    }
    return { ...base, detail: `PTR lookup error: ${msg}` };
  }
  if (ptrTargets.length === 0) {
    return { ...base, status: "missing", detail: `No PTR for ${ip}` };
  }
  const ptr = ptrTargets[0].toLowerCase();
  base.ptr = ptr;

  // FCrDNS — forward-confirm the PTR
  try {
    const fwd = await resolve4(ptr);
    base.fcrdnsOk = fwd.includes(ip);
  } catch {
    base.fcrdnsOk = false;
  }

  if (!base.fcrdnsOk) {
    return { ...base, status: "warn", detail: `PTR=${ptr} but ${ptr} A record does NOT include ${ip}` };
  }
  // Use base.expectedPtr (which may have been replaced by the per-IP override
  // above) as the source of truth, not the captured `expected` local.
  const effectiveExpected = base.expectedPtr;
  if (effectiveExpected && ptr !== effectiveExpected.toLowerCase()) {
    return { ...base, status: "fcrdns", detail: `PTR=${ptr}; expected ${effectiveExpected}` };
  }
  return { ...base, status: "ok", detail: `PTR=${ptr} (FCrDNS verified)` };
}

function fmtRow(r: PtrRow): string {
  const tag = r.status.toUpperCase().padEnd(7);
  const id = `#${r.nodeId}`.padEnd(5);
  const name = r.name.padEnd(18);
  const ip = (r.ip ?? "—").padEnd(16);
  return `  ${tag} ${id} ${name} ${ip} ${r.detail}`;
}

async function main() {
  const ovhNodes = await db.select().from(nodes).where(eq(nodes.type, "smtp"));
  if (ovhNodes.length === 0) {
    console.log("No SMTP nodes found. Exiting.");
    process.exit(0);
  }

  // Build the effective IP list by overlaying the postfix-relay outbound
  // IPs on top of the DB nodes (see OVH_RELAY_OUTBOUND_IPS docblock above).
  // Each unique external IP is checked once — the 9 nodes pointing at
  // 127.0.0.1 are collapsed into the 9 reserved relay IPs by index.
  const localhostNodes = ovhNodes
    .filter(n => n.host === "127.0.0.1")
    .sort((a, b) => a.id - b.id); // deterministic order so node→relay-IP labels are stable
  const realIpNodes = ovhNodes.filter(n => n.host && n.host !== "127.0.0.1");

  const synthetic: Array<{ id: number; name: string; host: string }> = [];
  // Map each localhost-relay node to one of the relay outbound IPs by
  // index; the 10th relay IP (VPS2) is already covered by realIpNodes.
  for (let i = 0; i < Math.min(localhostNodes.length, OVH_RELAY_OUTBOUND_IPS.length - 1); i++) {
    const n = localhostNodes[i];
    synthetic.push({ id: n.id, name: `${n.name} (relay→${OVH_RELAY_OUTBOUND_IPS[i]})`, host: OVH_RELAY_OUTBOUND_IPS[i] });
  }
  const targets = [...realIpNodes.map(n => ({ id: n.id, name: n.name, host: n.host as string })), ...synthetic];

  console.log(`\nG2 PTR/FCrDNS check — ${ovhNodes.length} OVH node(s) → ${targets.length} unique external IP(s) (after relay overlay)\n`);
  const results = await Promise.all(targets.map(t => checkOne(t)));

  // Print grouped by status
  for (const status of ["missing", "warn", "fcrdns", "ok", "error"] as const) {
    const group = results.filter(r => r.status === status);
    if (group.length === 0) continue;
    const header = {
      missing:  "MISSING — set PTR at OVH control panel (highest priority)",
      warn:     "FCrDNS FAIL — forward A record missing or wrong",
      fcrdns:   "FCrDNS OK but doesn't match HELO convention (cosmetic)",
      ok:       "OK — PTR set, FCrDNS verified, matches expected hostname",
      error:    "ERROR — lookup failed (network/DNS issue)",
    }[status];
    console.log(`[${status.toUpperCase()}] ${header}`);
    group.forEach(r => console.log(fmtRow(r)));
    console.log("");
  }

  const summary = {
    ok: results.filter(r => r.status === "ok").length,
    fcrdns: results.filter(r => r.status === "fcrdns").length,
    warn: results.filter(r => r.status === "warn").length,
    missing: results.filter(r => r.status === "missing").length,
    error: results.filter(r => r.status === "error").length,
  };
  console.log(`Summary: ${summary.ok} ok, ${summary.fcrdns} fcrdns-only, ${summary.warn} fcrdns-fail, ${summary.missing} missing, ${summary.error} error`);

  // Actionable instructions for OVH panel
  const needsAction = results.filter(r => r.status === "missing" || r.status === "warn" || r.status === "fcrdns");
  if (needsAction.length > 0) {
    console.log(`\nAction items (OVH control panel → IP > Reverse DNS):`);
    for (const r of needsAction) {
      const target = r.expectedPtr ?? `mail-${r.name.replace(/\s+/g, "-").toLowerCase()}.canada777.com`;
      console.log(`  - IP ${r.ip ?? "?"}   set PTR to:  ${target}`);
    }
    console.log(`\nAfter updating each PTR, also confirm the forward A record:`);
    console.log(`  add an A record   <hostname>  →  <ip>   in Cloudflare for canada777.com`);
  }

  // Exit code: nonzero if any IP is missing PTR or FCrDNS fails
  process.exit((summary.missing + summary.warn) > 0 ? 1 : 0);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(2);
});
