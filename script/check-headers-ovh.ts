import { assembleEmailData } from "../server/providers/smtp";
import type { EmailMessage } from "../server/providers/types";
import * as dgram from "dgram";

interface Finding {
  level: "ok" | "warn" | "fail";
  rule: string;
  detail: string;
}

interface NodeProfile {
  id: number;
  ehloHost: string;
  sendingDomain: string;
  fromEmail: string;
  dkimSelector?: string;
  dkimPrivateKey?: string;
}

const SAMPLE_HTML = `<html><body>Hi {{first_name}}, here's our weekly. <a href="https://t.example.com/api/unsubscribe/1?t=abcd">Unsubscribe</a></body></html>`;
const SAMPLE_TEXT = `Hi, here's our weekly. Unsubscribe: https://t.example.com/api/unsubscribe/1?t=abcd`;

function buildSampleMessage(p: NodeProfile, recipient: string): EmailMessage {
  const unsubUrl = `https://t.${p.sendingDomain}/api/unsubscribe/1?t=abcd`;
  return {
    to: recipient,
    from: p.fromEmail,
    fromName: "Weekly Digest",
    replyTo: `support@${p.sendingDomain}`,
    subject: "Your weekly update",
    html: SAMPLE_HTML,
    text: SAMPLE_TEXT,
    headers: {
      "List-Unsubscribe": `<${unsubUrl}>, <mailto:unsubscribe@${p.sendingDomain}?subject=unsubscribe>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      "Feedback-ID": `1:default:${p.sendingDomain}:mailforge`,
      "Precedence": "bulk",
    },
  };
}

function checkAssembledHeaders(p: NodeProfile, recipient: string): Finding[] {
  const findings: Finding[] = [];
  const msg = buildSampleMessage(p, recipient);
  const out = assembleEmailData(msg, {
    ehloHost: p.ehloHost,
    sendingDomain: p.sendingDomain,
    dkimSelector: p.dkimSelector ?? null,
    dkimPrivateKey: p.dkimPrivateKey ?? null,
  });
  const h = out.parsed;

  // 1. Message-ID alignment with sending domain
  const midDomain = (h["message-id"] || "").match(/@([^>]+)>/)?.[1] || "";
  if (midDomain.toLowerCase() === p.sendingDomain.toLowerCase()) {
    findings.push({ level: "ok", rule: "Message-ID aligns to sending domain", detail: midDomain });
  } else {
    findings.push({ level: "fail", rule: "Message-ID misaligned (Gmail/Yahoo penalty)", detail: `got @${midDomain}, expected @${p.sendingDomain}` });
  }

  // 2. Date header parses to RFC 2822 + within 60s of now
  const dateStr = h["date"] || "";
  const dateMs = Date.parse(dateStr);
  const skew = Math.abs(Date.now() - dateMs);
  if (Number.isNaN(dateMs)) {
    findings.push({ level: "fail", rule: "Date header parseable", detail: `unparseable: ${dateStr}` });
  } else if (skew > 60_000) {
    findings.push({ level: "fail", rule: "Date header within 60s of now", detail: `skew=${(skew / 1000).toFixed(1)}s` });
  } else {
    findings.push({ level: "ok", rule: "Date header within 60s", detail: `skew=${(skew / 1000).toFixed(1)}s` });
  }

  // 3. Return-Path same domain as From
  const rpDomain = (h["return-path"] || "").match(/@([^>]+)/)?.[1] || "";
  if (rpDomain.toLowerCase() === p.sendingDomain.toLowerCase()) {
    findings.push({ level: "ok", rule: "Return-Path aligned with From domain", detail: `<bounce@${rpDomain}>` });
  } else {
    findings.push({ level: "fail", rule: "Return-Path domain mismatch", detail: `got @${rpDomain}, expected @${p.sendingDomain}` });
  }

  // 4. List-Unsubscribe + RFC 8058 one-click
  const lu = h["list-unsubscribe"] || "";
  const lup = h["list-unsubscribe-post"] || "";
  if (!lu) {
    findings.push({ level: "fail", rule: "List-Unsubscribe present", detail: "missing" });
  } else {
    const httpsMatch = lu.match(/<(https:\/\/[^>]+)>/);
    if (!httpsMatch) {
      findings.push({ level: "fail", rule: "List-Unsubscribe contains HTTPS URL", detail: lu });
    } else {
      const luHost = new URL(httpsMatch[1]).hostname;
      if (luHost.endsWith(p.sendingDomain)) {
        findings.push({ level: "ok", rule: "List-Unsubscribe URL host aligned with sending domain", detail: luHost });
      } else {
        findings.push({ level: "fail", rule: "List-Unsubscribe URL host MISALIGNED (T-B1 regression)", detail: `${luHost} not under ${p.sendingDomain}` });
      }
    }
    if (!/<mailto:/i.test(lu)) {
      findings.push({ level: "warn", rule: "List-Unsubscribe should also have mailto fallback", detail: "no mailto: variant" });
    }
  }
  if (lup.trim().toLowerCase() === "list-unsubscribe=one-click") {
    findings.push({ level: "ok", rule: "RFC 8058 one-click List-Unsubscribe-Post", detail: lup });
  } else {
    findings.push({ level: "fail", rule: "List-Unsubscribe-Post must be 'List-Unsubscribe=One-Click'", detail: `got: ${lup || "(missing)"}` });
  }

  // 5. From / Reply-To / Subject sanity
  if (!/<.+@.+>/.test(h["from"] || h["from"] || "") && !/.+@.+/.test(h["from"] || "")) {
    findings.push({ level: "fail", rule: "From has email address", detail: h["from"] || "(missing)" });
  } else {
    findings.push({ level: "ok", rule: "From present", detail: h["from"] });
  }
  if (h["reply-to"] && !/.+@.+/.test(h["reply-to"])) {
    findings.push({ level: "fail", rule: "Reply-To valid", detail: h["reply-to"] });
  }

  // 6. No CRLF injection slipped through (no \r or \n in any value)
  for (const hdr of out.headers) {
    if (/[\r\n\x00]/.test(hdr.value)) {
      findings.push({ level: "fail", rule: `Header ${hdr.name} contains CRLF/NUL`, detail: JSON.stringify(hdr.value) });
    }
  }

  // 7. DKIM-Signature present when creds supplied
  const hasDkim = /^DKIM-Signature:/m.test(out.dataBlock);
  if (p.dkimPrivateKey && p.dkimSelector) {
    if (hasDkim) findings.push({ level: "ok", rule: "DKIM-Signature added", detail: `selector=${p.dkimSelector} d=${p.sendingDomain}` });
    else findings.push({ level: "fail", rule: "DKIM creds present but no DKIM-Signature in DATA", detail: "(check signDkim error log)" });
  } else {
    findings.push({ level: "warn", rule: "No DKIM creds for this node — unsigned send", detail: "set node.dkimPrivateKey + dkimSelector" });
  }

  // 8. EHLO host is NOT 127.0.0.1 / localhost
  if (/^(127\.|localhost)/i.test(p.ehloHost)) {
    findings.push({ level: "fail", rule: "EHLO host must be FQDN, not loopback", detail: p.ehloHost });
  } else {
    findings.push({ level: "ok", rule: "EHLO host is FQDN", detail: p.ehloHost });
  }

  return findings;
}

/**
 * Lightweight NTP query (SNTP v3) — no deps. Returns the server's NTP
 * timestamp in ms or rejects on timeout.
 */
function queryNtp(server = "pool.ntp.org", timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const packet = Buffer.alloc(48);
    packet[0] = 0x1b;
    const timer = setTimeout(() => { sock.close(); reject(new Error(`NTP timeout to ${server}`)); }, timeoutMs);
    sock.on("message", (msg) => {
      clearTimeout(timer);
      sock.close();
      const secs = msg.readUInt32BE(40) - 2208988800;
      const frac = msg.readUInt32BE(44) / 0xffffffff;
      resolve((secs + frac) * 1000);
    });
    sock.on("error", (e) => { clearTimeout(timer); sock.close(); reject(e); });
    sock.send(packet, 0, packet.length, 123, server);
  });
}

async function checkClockSkew(): Promise<Finding[]> {
  try {
    const ntpMs = await queryNtp();
    const skew = Math.abs(Date.now() - ntpMs);
    if (skew > 60_000) {
      return [{ level: "fail", rule: "System clock vs NTP within 60s", detail: `skew=${(skew / 1000).toFixed(2)}s — Date headers will be flagged by ISPs` }];
    } else if (skew > 5_000) {
      return [{ level: "warn", rule: "System clock vs NTP within 5s", detail: `skew=${(skew / 1000).toFixed(2)}s` }];
    } else {
      return [{ level: "ok", rule: "System clock vs NTP", detail: `skew=${(skew / 1000).toFixed(2)}s` }];
    }
  } catch (e) {
    return [{ level: "warn", rule: "NTP check skipped", detail: e instanceof Error ? e.message : String(e) }];
  }
}

const PROFILES: NodeProfile[] = [
  { id: 0, ehloHost: "mail6.play-777-now.com", sendingDomain: "play-777-now.com", fromEmail: "noreply@play-777-now.com" },
  { id: 1, ehloHost: "mail.canada777.today",   sendingDomain: "canada777.today",   fromEmail: "noreply@canada777.today" },
  { id: 2, ehloHost: "mail.newyorkslot.com",   sendingDomain: "newyorkslot.com",   fromEmail: "noreply@newyorkslot.com" },
  { id: 3, ehloHost: "mail.american777.com",   sendingDomain: "american777.com",   fromEmail: "noreply@american777.com" },
  { id: 4, ehloHost: "mail.newfoundland777.ca",sendingDomain: "newfoundland777.ca",fromEmail: "noreply@newfoundland777.ca" },
];

async function main() {
  let totalOk = 0, totalWarn = 0, totalFail = 0;
  console.log("=== T-OVH-50 header hygiene preflight ===\n");

  console.log("--- Clock skew ---");
  for (const f of await checkClockSkew()) {
    const tag = f.level === "ok" ? "✅" : f.level === "warn" ? "⚠️" : "❌";
    console.log(`  ${tag} ${f.rule}: ${f.detail}`);
    if (f.level === "ok") totalOk++; else if (f.level === "warn") totalWarn++; else totalFail++;
  }

  for (const p of PROFILES) {
    console.log(`\n--- node ${p.id}: ${p.ehloHost} (${p.sendingDomain}) ---`);
    const findings = checkAssembledHeaders(p, "seed@gmail.com");
    for (const f of findings) {
      const tag = f.level === "ok" ? "✅" : f.level === "warn" ? "⚠️" : "❌";
      console.log(`  ${tag} ${f.rule}: ${f.detail}`);
      if (f.level === "ok") totalOk++; else if (f.level === "warn") totalWarn++; else totalFail++;
    }
  }

  console.log(`\n=== Summary: ${totalOk} ok / ${totalWarn} warn / ${totalFail} fail ===`);
  console.log(`\nNote: Received headers are added by the local SMTP relay AFTER mailforge`);
  console.log(`hands off DATA, so 127.0.0.1 leakage in Received cannot be fixed in mailforge`);
  console.log(`code. Fix is on the relay side and deployed via:`);
  console.log(`    OVH_SSH_USER=... OVH_SSH_HOST=... OVH_SSH_PASSWORD=... \\`);
  console.log(`      bash script/deploy-ovh-header-checks.sh`);
  console.log(`(installs /etc/postfix/header_checks_smtp_out + smtp_header_checks main.cf entry).`);

  process.exit(totalFail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(2);
});
