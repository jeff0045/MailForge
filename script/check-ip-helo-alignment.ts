#!/usr/bin/env tsx
/**
 * T-21 (2026-05-09): DB ↔ live-infra drift validator for the per-domain
 * dedicated-outbound-IP wiring. Companion to check-ovh-sender-alignment.ts
 * (which validates master.cf vs sender_transport vs SPF vs PTR) — this
 * script validates that sending_domains rows MATCH what's actually
 * deployed.
 *
 * For each sending_domains row with a postfix_transport set, asserts:
 *   1. /etc/postfix/master.cf has a smtp<NNN> service block whose
 *        smtp_bind_address  == sending_domains.outbound_ip
 *        smtp_helo_name     == sending_domains.helo_hostname
 *      AND a 127.0.0.1:<listener_port> smtpd listener whose
 *        content_filter == <transport>:
 *   2. /etc/postfix/sender_transport maps  domain -> <transport>:
 *   3. ip -4 -o addr show ens3 includes the outbound_ip
 *      AND /etc/netplan/60-failover-ips.yaml lists outbound_ip/32
 *   4. The Cloudflare A record for helo_hostname (using the per-row
 *      cloudflare_zone_id + cloudflare_api_token) resolves to outbound_ip
 *
 * Deferred rows (outbound_ip IS NULL) are reported but not asserted on
 * (they intentionally don't exist on the box yet).
 *
 * Read-only: no DB writes, no SCP-up, no production side effects.
 *
 * Exit codes:
 *   0 — every active row is fully aligned (DB == infra)
 *   1 — at least one drift; details printed
 *   2 — environment / fetch error (couldn't reach the VPS or DB)
 *
 * Run:
 *   bash -c 'ALLOW_PROD_DB_FROM_DEV=true export SSHPASS="$OVH_SSH_PASSWORD"; \
 *     npx tsx script/check-ip-helo-alignment.ts'
 *
 * Required env: OVH_SSH_USER, OVH_SSH_HOST, OVH_SSH_PASSWORD,
 *               ALLOW_PROD_DB_FROM_DEV=true.
 */
import { promisify } from "util";
import { execFile } from "child_process";
import { cloudflareService } from "../server/services/cloudflare";
import { loadAssignments, type Assignment } from "./lib/sending-ip-assignments";

const execFileP = promisify(execFile);

interface RemoteState {
  masterCf: string;
  senderTransport: string;
  ensIps: string[];      // IPs bound on ens3 (no /CIDR)
  netplanYaml: string;   // /etc/netplan/60-failover-ips.yaml contents
}

async function fetchRemoteState(): Promise<RemoteState> {
  const user = process.env.OVH_SSH_USER;
  const host = process.env.OVH_SSH_HOST;
  const pass = process.env.OVH_SSH_PASSWORD;
  if (!user || !host || !pass) {
    throw new Error("OVH_SSH_USER / OVH_SSH_HOST / OVH_SSH_PASSWORD must be set in env.");
  }
  const env = { ...process.env, SSHPASS: pass };
  const { stdout } = await execFileP(
    "sshpass",
    [
      "-e",
      "ssh",
      "-o", "StrictHostKeyChecking=no",
      "-o", "ConnectTimeout=15",
      `${user}@${host}`,
      "echo '---MASTERCF---'; sudo -n cat /etc/postfix/master.cf;" +
        " echo '---SENDERTRANSPORT---'; sudo -n cat /etc/postfix/sender_transport;" +
        " echo '---ENSIPS---'; ip -4 -o addr show ens3 | awk '{print $4}';" +
        " echo '---NETPLAN---'; sudo -n cat /etc/netplan/60-failover-ips.yaml;" +
        " echo '---END---'",
    ],
    { env, maxBuffer: 4 * 1024 * 1024 }
  );
  const grab = (start: string, end: string) => {
    const re = new RegExp(`---${start}---\\n([\\s\\S]*?)\\n---${end}---`);
    const m = stdout.match(re);
    if (!m) throw new Error(`Failed to extract ${start} from remote payload.`);
    return m[1];
  };
  const ensRaw = grab("ENSIPS", "NETPLAN");
  const ensIps = ensRaw
    .split("\n")
    .map((l) => l.trim().replace(/\/.*$/, ""))
    .filter(Boolean);
  return {
    masterCf: grab("MASTERCF", "SENDERTRANSPORT"),
    senderTransport: grab("SENDERTRANSPORT", "ENSIPS"),
    ensIps,
    netplanYaml: grab("NETPLAN", "END"),
  };
}

interface SmtpService {
  bindIp: string | null;
  heloName: string | null;
}

/**
 * Parse master.cf into:
 *   - services:  smtpXXX -> { bindIp, heloName }
 *   - listeners: 127.0.0.1:<port> -> content_filter transport name
 */
function parseMasterCf(text: string): {
  services: Map<string, SmtpService>;
  listeners: Map<number, string>; // port -> transport
} {
  const services = new Map<string, SmtpService>();
  const listeners = new Map<number, string>();
  let curSvc: SmtpService | null = null;
  let curListenerPort: number | null = null;

  for (const rawLine of text.split("\n")) {
    if (/^\s*#/.test(rawLine) || rawLine.trim() === "") continue;

    if (!/^\s/.test(rawLine)) {
      // New service line.
      curSvc = null;
      curListenerPort = null;
      const cols = rawLine.split(/\s+/);
      const name = cols[0];
      if (/^smtp\d+$/.test(name)) {
        curSvc = { bindIp: null, heloName: null };
        services.set(name, curSvc);
      } else {
        const lm = name.match(/^127\.0\.0\.1:(\d+)$/);
        if (lm) curListenerPort = parseInt(lm[1], 10);
      }
      continue;
    }

    if (curSvc) {
      const bindMatch = rawLine.match(/-o\s+smtp_bind_address\s*=\s*([0-9.]+)/);
      if (bindMatch) curSvc.bindIp = bindMatch[1];
      const heloMatch = rawLine.match(/-o\s+smtp_helo_name\s*=\s*([\w.-]+)/);
      if (heloMatch) curSvc.heloName = heloMatch[1].toLowerCase();
    } else if (curListenerPort != null) {
      const cfMatch = rawLine.match(/-o\s+content_filter\s*=\s*([\w.-]+):/);
      if (cfMatch) listeners.set(curListenerPort, cfMatch[1]);
    }
  }
  return { services, listeners };
}

function parseSenderTransport(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^(\S+)\s+(\S+)\s*$/);
    if (!m) continue;
    map.set(m[1].toLowerCase(), m[2].replace(/:.*$/, ""));
  }
  return map;
}

interface Drift {
  domain: string;
  source: string; // which source-of-truth file the operator should fix
  message: string;
}

async function checkCloudflareARecord(
  a: Assignment & { outboundIp: string }
): Promise<Drift | null> {
  if (!a.cloudflareZoneId || !a.cloudflareApiToken) {
    return {
      domain: a.domain,
      source: "sending_domains.cloudflare_*",
      message: `${a.domain} has no Cloudflare creds in DB; cannot validate A record for ${a.helo}.`,
    };
  }
  const cfg = { zoneId: a.cloudflareZoneId, apiToken: a.cloudflareApiToken };
  let records;
  try {
    records = await cloudflareService.listDnsRecords(cfg, "A", a.helo);
  } catch (err) {
    return {
      domain: a.domain,
      source: "Cloudflare API",
      message: `Cloudflare lookup for A ${a.helo} failed: ${(err as Error).message}`,
    };
  }
  if (records.length === 0) {
    return {
      domain: a.domain,
      source: "Cloudflare DNS",
      message: `No A record for ${a.helo}. Run: ALLOW_PROD_DB_FROM_DEV=true npx tsx script/deploy-t6-dedicated-ips.ts --apply`,
    };
  }
  // Cloudflare allows multiple A records per name (round-robin). For our
  // setup the helo MUST resolve to exactly the dedicated outbound IP —
  // any extra A record means MX / outbound traffic can land on a sibling
  // IP whose PTR/HELO won't match this domain (deliverability tank). So
  // we require exactly one record AND it must equal outbound_ip.
  const contents = records.map((r) => r.content);
  if (records.length > 1) {
    return {
      domain: a.domain,
      source: "Cloudflare DNS",
      message: `A ${a.helo} has ${records.length} records [${contents.join(", ")}], expected exactly 1 = ${a.outboundIp}. Round-robin would route some traffic via the wrong IP / HELO.`,
    };
  }
  if (contents[0] !== a.outboundIp) {
    return {
      domain: a.domain,
      source: "Cloudflare DNS",
      message: `A ${a.helo} = ${contents[0]}, expected ${a.outboundIp}. Run deploy-t6-dedicated-ips.ts --apply.`,
    };
  }
  return null;
}

async function main() {
  console.log(`\nT-21 DB ↔ live-infra alignment check (sending_domains vs OVH master.cf/sender_transport/netplan/ens3 + Cloudflare)\n`);

  let assignments: Assignment[];
  try {
    assignments = await loadAssignments();
  } catch (err) {
    console.error(`FATAL (DB): ${(err as Error).message}`);
    process.exit(2);
  }
  if (assignments.length === 0) {
    console.error("FATAL: sending_domains has zero rows with postfix_transport set.");
    process.exit(2);
  }

  let remote: RemoteState;
  try {
    remote = await fetchRemoteState();
    console.log(`  fetched master.cf (${remote.masterCf.length}b), sender_transport (${remote.senderTransport.length}b), ${remote.ensIps.length} bound IPs, netplan yaml (${remote.netplanYaml.length}b) from ${process.env.OVH_SSH_HOST}\n`);
  } catch (err) {
    console.error(`FATAL (SSH): ${(err as Error).message}`);
    process.exit(2);
  }

  const { services, listeners } = parseMasterCf(remote.masterCf);
  const senderMap = parseSenderTransport(remote.senderTransport);

  const drifts: Drift[] = [];
  let okCount = 0;

  for (const a of assignments) {
    if (a.status === "deferred") {
      console.log(`  [skip] ${a.domain.padEnd(24)} deferred (outbound_ip is NULL — transport=${a.postfixTransport} reserved)`);
      continue;
    }
    const ip = a.outboundIp!;
    const rowDrifts: Drift[] = [];

    // (1a) master.cf service with matching bind + helo
    const svc = services.get(a.postfixTransport);
    if (!svc) {
      rowDrifts.push({
        domain: a.domain, source: "/etc/postfix/master.cf",
        message: `transport ${a.postfixTransport} not found. Re-run script/deploy-ovh-sender-transport.sh.`,
      });
    } else {
      if (svc.bindIp !== ip) {
        rowDrifts.push({
          domain: a.domain, source: "/etc/postfix/master.cf",
          message: `${a.postfixTransport} smtp_bind_address=${svc.bindIp ?? "(unset)"}, expected ${ip} (sending_domains.outbound_ip).`,
        });
      }
      if (svc.heloName !== a.helo.toLowerCase()) {
        rowDrifts.push({
          domain: a.domain, source: "/etc/postfix/master.cf",
          message: `${a.postfixTransport} smtp_helo_name=${svc.heloName ?? "(unset)"}, expected ${a.helo} (sending_domains.helo_hostname).`,
        });
      }
    }

    // (1b) 127.0.0.1:<listener_port> smtpd listener routes via this transport
    const listenerTransport = listeners.get(a.listenerPort);
    if (!listenerTransport) {
      rowDrifts.push({
        domain: a.domain, source: "/etc/postfix/master.cf",
        message: `127.0.0.1:${a.listenerPort} smtpd listener not found. Re-run script/deploy-ovh-sender-transport.sh.`,
      });
    } else if (listenerTransport !== a.postfixTransport) {
      rowDrifts.push({
        domain: a.domain, source: "/etc/postfix/master.cf",
        message: `127.0.0.1:${a.listenerPort} content_filter=${listenerTransport}:, expected ${a.postfixTransport}: (mailforge node would send via wrong IP).`,
      });
    }

    // (2) sender_transport maps domain -> this transport
    const stTransport = senderMap.get(a.domain.toLowerCase());
    if (!stTransport) {
      rowDrifts.push({
        domain: a.domain, source: "/etc/postfix/sender_transport",
        message: `domain not present in sender_transport. Re-run script/deploy-ovh-sender-transport.sh.`,
      });
    } else if (stTransport !== a.postfixTransport) {
      rowDrifts.push({
        domain: a.domain, source: "/etc/postfix/sender_transport",
        message: `sender_transport routes ${a.domain} -> ${stTransport}, expected ${a.postfixTransport} (sending_domains.postfix_transport).`,
      });
    }

    // (3a) IP bound on ens3
    if (!remote.ensIps.includes(ip)) {
      rowDrifts.push({
        domain: a.domain, source: "ens3 (netplan)",
        message: `${ip} is NOT bound on ens3. Postfix will fail with "Cannot assign requested address" on every send.`,
      });
    }

    // (3b) IP listed in netplan failover yaml (so it survives reboot)
    const ipRe = new RegExp(`(^|\\s)-\\s+${ip.replace(/\./g, "\\.")}/32(\\s|$)`, "m");
    if (!ipRe.test(remote.netplanYaml)) {
      rowDrifts.push({
        domain: a.domain, source: "/etc/netplan/60-failover-ips.yaml",
        message: `${ip}/32 not listed in 60-failover-ips.yaml — IP is bound now but will not survive a reboot. Re-run script/deploy-ovh-sender-transport.sh.`,
      });
    }

    // (4) Cloudflare A record
    const cfDrift = await checkCloudflareARecord({ ...a, outboundIp: ip });
    if (cfDrift) rowDrifts.push(cfDrift);

    if (rowDrifts.length === 0) {
      okCount++;
      console.log(`  [OK]   ${a.domain.padEnd(24)} ip=${ip.padEnd(16)} transport=${a.postfixTransport.padEnd(8)} port=${String(a.listenerPort).padEnd(6)} helo=${a.helo}`);
    } else {
      console.log(`  [FAIL] ${a.domain.padEnd(24)} ip=${ip.padEnd(16)} transport=${a.postfixTransport.padEnd(8)} port=${String(a.listenerPort).padEnd(6)} helo=${a.helo}`);
      drifts.push(...rowDrifts);
    }
  }

  console.log("");
  if (drifts.length === 0) {
    console.log(`OK: ${okCount} active assignment(s) are fully aligned (DB == master.cf == sender_transport == ens3 == netplan == Cloudflare).`);
    process.exit(0);
  }

  console.log(`FAIL: ${drifts.length} drift(s) across ${new Set(drifts.map((d) => d.domain)).size} sending domain(s):\n`);
  for (const d of drifts) {
    console.log(`  - [${d.domain}] ${d.message}`);
    console.log(`      fix in: ${d.source}\n`);
  }
  process.exit(1);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(2);
});
