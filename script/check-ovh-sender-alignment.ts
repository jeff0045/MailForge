#!/usr/bin/env tsx
/**
 * T-7: 4-way OVH sender-alignment validator.
 *
 * The per-IP sending wiring (see `replit.md` "OVH IP infrastructure" + see
 * `script/deploy-ovh-sender-transport.sh`) depends on a 4-way alignment:
 *
 *   (envelope sender domain in /etc/postfix/sender_transport)
 *      ↔ (smtp_bind_address on the smtpXXX service in /etc/postfix/master.cf)
 *      ↔ (smtp_helo_name      on that same smtpXXX service)
 *      ↔ (the sender domain's published SPF + PTR/FCrDNS for the bind IP)
 *
 * Any future edit to one of those four (e.g. someone adds a new sending
 * domain to sender_transport but forgets to add the corresponding smtpXXX
 * block in master.cf, OR rotates a bind_ip without updating SPF) silently
 * breaks SPF/DMARC alignment for an entire domain. Gmail/Outlook will
 * spam-folder with no in-app signal until reputation tanks.
 *
 * This script:
 *   1. SCPs /etc/postfix/master.cf and /etc/postfix/sender_transport from
 *      the OVH VPS via sshpass (read-only).
 *   2. Parses master.cf into smtpXXX → { bindIp, heloName }.
 *   3. Parses sender_transport into senderDomain → smtpXXX.
 *   4. For each sender_domain, asserts:
 *        a. The transport name resolves to a service block in master.cf.
 *        b. helo_name endsWith(`.<sender_domain>`) (HELO/EHLO alignment).
 *        c. bind_ip is authorized by the sender_domain's SPF (recursive
 *           expansion via expandSpf, mirrors check-spf-ovh.ts).
 *        d. PTR(bind_ip) FCrDNS-verifies AND equals helo_name (mirrors
 *           check-ptr-ovh.ts).
 *   5. Exits non-zero on ANY mismatch with a clear "fix this in <file>"
 *      message.
 *
 * Read-only: no DB writes, no SCP-up, no production side effects.
 *
 * Run:
 *   bash -c 'export SSHPASS="$OVH_SSH_PASSWORD"; npx tsx script/check-ovh-sender-alignment.ts'
 *
 * Required env: OVH_SSH_USER, OVH_SSH_HOST, OVH_SSH_PASSWORD.
 */
import dns from "dns";
import { promisify } from "util";
import { execFile } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const execFileP = promisify(execFile);
const resolveTxt = promisify(dns.resolveTxt);
const resolve4 = promisify(dns.resolve4);
const resolveMx = promisify(dns.resolveMx);
const reverse = promisify(dns.reverse);

// ---------- Remote file fetch ----------

async function fetchRemoteFiles(): Promise<{ masterCf: string; senderTransport: string }> {
  const user = process.env.OVH_SSH_USER;
  const host = process.env.OVH_SSH_HOST;
  const pass = process.env.OVH_SSH_PASSWORD;
  if (!user || !host || !pass) {
    throw new Error("OVH_SSH_USER / OVH_SSH_HOST / OVH_SSH_PASSWORD must be set in env.");
  }
  // sshpass -e reads SSHPASS from the env we pass through.
  const env = { ...process.env, SSHPASS: pass };
  const tmp = mkdtempSync(join(tmpdir(), "ovh-align-"));
  try {
    // One ssh session, cat both files framed by sentinels — avoids two
    // sshpass invocations and works without sudo (both files are 0644).
    const { stdout } = await execFileP(
      "sshpass",
      [
        "-e",
        "ssh",
        "-o", "StrictHostKeyChecking=no",
        "-o", "ConnectTimeout=15",
        `${user}@${host}`,
        "echo '---MASTERCF---'; sudo -n cat /etc/postfix/master.cf; echo '---SENDERTRANSPORT---'; sudo -n cat /etc/postfix/sender_transport; echo '---END---'",
      ],
      { env, maxBuffer: 4 * 1024 * 1024 }
    );
    const masterMatch = stdout.match(/---MASTERCF---\n([\s\S]*?)\n---SENDERTRANSPORT---/);
    const senderMatch = stdout.match(/---SENDERTRANSPORT---\n([\s\S]*?)\n---END---/);
    if (!masterMatch || !senderMatch) {
      throw new Error("Failed to parse remote payload (sentinels not found). SSH session may have errored.");
    }
    return { masterCf: masterMatch[1], senderTransport: senderMatch[1] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- master.cf parser ----------

interface SmtpService {
  name: string;
  bindIp: string | null;
  heloName: string | null;
  rawLines: string[];
}

/**
 * Parse postfix master.cf service blocks. A service starts at a line whose
 * first column is `smtp\d+`/word (and the second column is `unix`|`inet`).
 * Continuation lines start with whitespace and carry `-o key=value` flags.
 */
function parseMasterCf(text: string): Map<string, SmtpService> {
  const services = new Map<string, SmtpService>();
  let current: SmtpService | null = null;
  for (const rawLine of text.split("\n")) {
    if (/^\s*#/.test(rawLine) || rawLine.trim() === "") {
      // comments + blank lines don't terminate a service block in master.cf
      continue;
    }
    if (!/^\s/.test(rawLine)) {
      // New service definition: first column = service name.
      const cols = rawLine.split(/\s+/);
      const name = cols[0];
      // Only track services we care about (smtpXXX style + smtp).
      if (/^smtp\d+$/.test(name)) {
        current = { name, bindIp: null, heloName: null, rawLines: [rawLine] };
        services.set(name, current);
      } else {
        current = null;
      }
      continue;
    }
    if (current) {
      current.rawLines.push(rawLine);
      const bindMatch = rawLine.match(/-o\s+smtp_bind_address\s*=\s*([0-9.]+)/);
      if (bindMatch) current.bindIp = bindMatch[1];
      const heloMatch = rawLine.match(/-o\s+smtp_helo_name\s*=\s*([\w.-]+)/);
      if (heloMatch) current.heloName = heloMatch[1].toLowerCase();
    }
  }
  return services;
}

// ---------- sender_transport parser ----------

/**
 * Parse a postfix hash-map source file. Lines look like:
 *   american777.com    smtp204:
 * Comments and blank lines are skipped. The trailing `:` on the transport
 * is stripped (postfix allows `transport:nexthop`; for our case nexthop
 * is empty so it's just `smtpXXX:`).
 */
function parseSenderTransport(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^(\S+)\s+(\S+)\s*$/);
    if (!m) continue;
    const domain = m[1].toLowerCase();
    const transport = m[2].replace(/:.*$/, ""); // strip ':<nexthop>'
    map.set(domain, transport);
  }
  return map;
}

// ---------- SPF expander (mirrors check-spf-ovh.ts) ----------

const MAX_INCLUDE_DEPTH = 8;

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

async function expandSpf(domain: string, depth: number, visited: Set<string>): Promise<Set<string>> {
  const ips = new Set<string>();
  if (depth > MAX_INCLUDE_DEPTH) return ips;
  const key = `${domain}:${depth}`;
  if (visited.has(key)) return ips;
  visited.add(key);
  const spf = await fetchSpfTxt(domain);
  if (!spf) return ips;
  const tokens = spf.split(/\s+/).slice(1);
  for (const tokRaw of tokens) {
    const tok = tokRaw.replace(/^[+~?-]/, "");
    if (/^all$/i.test(tok)) continue;
    if (/^ip4:/i.test(tok)) { ips.add(tok.slice(4)); continue; }
    if (/^ip6:/i.test(tok)) continue;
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
      const sub = await expandSpf(tok.slice(8), depth + 1, visited);
      sub.forEach(ip => ips.add(ip));
      continue;
    }
    if (/^redirect=/i.test(tok)) {
      const sub = await expandSpf(tok.slice(9), depth + 1, visited);
      sub.forEach(ip => ips.add(ip));
      continue;
    }
  }
  return ips;
}

function ipIsAuthorized(ip: string, authorized: Set<string>): boolean {
  if (authorized.has(ip)) return true;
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

// ---------- PTR/FCrDNS check (mirrors check-ptr-ovh.ts) ----------

async function ptrCheck(ip: string): Promise<{ ptr: string | null; fcrdnsOk: boolean; detail: string }> {
  let ptrTargets: string[];
  try {
    ptrTargets = await reverse(ip);
  } catch (err) {
    const msg = (err as Error).message ?? "";
    if (/ENOTFOUND|ENODATA/i.test(msg)) {
      return { ptr: null, fcrdnsOk: false, detail: `No PTR for ${ip}` };
    }
    return { ptr: null, fcrdnsOk: false, detail: `PTR lookup error: ${msg}` };
  }
  if (ptrTargets.length === 0) {
    return { ptr: null, fcrdnsOk: false, detail: `No PTR for ${ip}` };
  }
  const ptr = ptrTargets[0].toLowerCase();
  let fcrdnsOk = false;
  try {
    const fwd = await resolve4(ptr);
    fcrdnsOk = fwd.includes(ip);
  } catch { /* ignore */ }
  return { ptr, fcrdnsOk, detail: fcrdnsOk ? `PTR=${ptr} (FCrDNS verified)` : `PTR=${ptr} but A record does NOT include ${ip}` };
}

// ---------- Alignment check ----------

interface Mismatch {
  senderDomain: string;
  fixIn: string; // file the operator should edit
  message: string;
}

async function main() {
  console.log("\nT-7 OVH sender-alignment check (master.cf ↔ sender_transport ↔ SPF ↔ PTR)\n");

  let masterCf: string;
  let senderTransport: string;
  try {
    const fetched = await fetchRemoteFiles();
    masterCf = fetched.masterCf;
    senderTransport = fetched.senderTransport;
    console.log(`  fetched master.cf (${masterCf.length} bytes) + sender_transport (${senderTransport.length} bytes) from ${process.env.OVH_SSH_HOST}\n`);
  } catch (err) {
    console.error(`FATAL: ${(err as Error).message}`);
    process.exit(2);
  }

  const services = parseMasterCf(masterCf);
  const senderMap = parseSenderTransport(senderTransport);

  if (senderMap.size === 0) {
    console.error("FATAL: parsed zero sender_transport entries — file empty or unparseable.");
    process.exit(2);
  }

  console.log(`  parsed ${services.size} smtpXXX service(s) in master.cf and ${senderMap.size} sender_transport entry/entries\n`);

  const mismatches: Mismatch[] = [];
  // Cache SPF per domain (avoids redundant DNS for same-domain checks).
  const spfCache = new Map<string, Set<string>>();

  for (const [senderDomain, transportName] of senderMap.entries()) {
    const svc = services.get(transportName);
    // (a) transport must exist as a service in master.cf
    if (!svc) {
      mismatches.push({
        senderDomain,
        fixIn: "/etc/postfix/master.cf (or /etc/postfix/sender_transport)",
        message: `sender_transport routes ${senderDomain} → ${transportName}: but no service named "${transportName}" exists in master.cf. Either add the smtpXXX service block (with smtp_bind_address + smtp_helo_name) or remove the sender_transport line.`,
      });
      continue;
    }
    if (!svc.bindIp) {
      mismatches.push({
        senderDomain,
        fixIn: "/etc/postfix/master.cf",
        message: `${transportName} service is missing -o smtp_bind_address=... (cannot enforce per-IP isolation for ${senderDomain}).`,
      });
      continue;
    }
    if (!svc.heloName) {
      mismatches.push({
        senderDomain,
        fixIn: "/etc/postfix/master.cf",
        message: `${transportName} service is missing -o smtp_helo_name=... (HELO/EHLO will fall back to myhostname and break SPF alignment for ${senderDomain}).`,
      });
      continue;
    }

    // (b) HELO alignment: helo_name must end with ".<sender_domain>" — i.e.
    //     be a subdomain of the envelope-sender domain. Per task spec this
    //     is a strict suffix check (the bare-domain case "helo == sender"
    //     is intentionally rejected because per-IP HELOs in our setup are
    //     always "mail.<domain>", "mailN.<domain>", etc.).
    if (!svc.heloName.endsWith(`.${senderDomain}`)) {
      mismatches.push({
        senderDomain,
        fixIn: "/etc/postfix/master.cf",
        message: `${transportName} smtp_helo_name="${svc.heloName}" does NOT end with ".${senderDomain}" (HELO must be a subdomain of the sender domain for SPF/HELO alignment).`,
      });
    }

    // (c) SPF: bind_ip must be authorized by the sender_domain's SPF.
    let spfIps = spfCache.get(senderDomain);
    if (!spfIps) {
      spfIps = await expandSpf(senderDomain, 0, new Set<string>());
      spfCache.set(senderDomain, spfIps);
    }
    if (spfIps.size === 0) {
      mismatches.push({
        senderDomain,
        fixIn: "Cloudflare DNS (TXT @)",
        message: `${senderDomain} has no SPF record at all — every message routed via ${transportName} (bind ${svc.bindIp}) will fail SPF.`,
      });
    } else if (!ipIsAuthorized(svc.bindIp, spfIps)) {
      mismatches.push({
        senderDomain,
        fixIn: "Cloudflare DNS (TXT @ on " + senderDomain + ")",
        message: `${senderDomain} SPF does NOT authorize ${svc.bindIp} (the bind IP for ${transportName}). Add "ip4:${svc.bindIp}" to the SPF record.`,
      });
    }

    // (d) PTR: bind_ip's PTR must FCrDNS-verify AND equal helo_name.
    const { ptr, fcrdnsOk, detail } = await ptrCheck(svc.bindIp);
    if (!ptr) {
      mismatches.push({
        senderDomain,
        fixIn: "OVH control panel → IP → Reverse DNS",
        message: `${svc.bindIp} (${transportName} for ${senderDomain}) has no PTR record. Set PTR to "${svc.heloName}".`,
      });
    } else if (!fcrdnsOk) {
      mismatches.push({
        senderDomain,
        fixIn: "Cloudflare DNS (A record)",
        message: `${svc.bindIp} PTR=${ptr} but FCrDNS fails: ${detail}. Add an A record ${ptr} → ${svc.bindIp}.`,
      });
    } else if (ptr !== svc.heloName) {
      mismatches.push({
        senderDomain,
        fixIn: "OVH control panel → IP → Reverse DNS (or master.cf)",
        message: `${svc.bindIp} PTR="${ptr}" does NOT equal ${transportName} smtp_helo_name="${svc.heloName}". Either fix PTR at OVH or change smtp_helo_name in master.cf so they match.`,
      });
    }

    // Status line per checked domain (printed for ops legibility).
    const status = mismatches.find(m => m.senderDomain === senderDomain) ? "FAIL" : "OK";
    console.log(`  [${status}] ${senderDomain.padEnd(28)} via ${transportName.padEnd(8)} bind=${svc.bindIp.padEnd(16)} helo=${svc.heloName}`);
  }

  console.log("");

  if (mismatches.length === 0) {
    console.log(`OK: all ${senderMap.size} sender_transport entries are 4-way aligned (transport + HELO + SPF + PTR).`);
    process.exit(0);
  }

  console.log(`FAIL: ${mismatches.length} alignment issue(s) across ${new Set(mismatches.map(m => m.senderDomain)).size} sender domain(s):\n`);
  for (const m of mismatches) {
    console.log(`  - [${m.senderDomain}]  ${m.message}`);
    console.log(`      fix in: ${m.fixIn}\n`);
  }
  process.exit(1);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(2);
});
