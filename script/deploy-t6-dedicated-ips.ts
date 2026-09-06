#!/usr/bin/env tsx
/**
 * Move sending domains onto their dedicated outbound OVH IPs by flipping
 * each domain's `mail.<domain>` Cloudflare A record to the new IP. Reads
 * the assignment list from `sending_domains` (T-21, 2026-05-09) — to add
 * a new dedicated-IP domain:
 *
 *   UPDATE sending_domains
 *      SET outbound_ip='<ip>',
 *          postfix_transport='smtp<NNN>',
 *          listener_port=10<NNN>,
 *          helo_hostname='mail.<domain>'
 *    WHERE domain='<domain>';
 *
 * then re-run this script + `script/deploy-ovh-sender-transport.sh`.
 *
 * What this script does (idempotent):
 *   1. Loads every sending_domains row that has an outbound_ip set.
 *   2. For each row, reads the per-domain Cloudflare credentials from
 *      the same table (cloudflare_zone_id + cloudflare_api_token).
 *   3. Looks up the existing A record for `mail.<domain>` (which is also
 *      the MX target). If it already points at the target IP, leaves it
 *      alone. Otherwise rewrites it to outbound_ip, DNS-only
 *      (proxied=false), TTL=300 so rollback is < 5 min.
 *   4. Prints a precedence-safe summary: BEFORE → AFTER + a one-shot
 *      rollback command for every record we changed.
 *
 * What this script does NOT do (manual / out-of-band):
 *   - Edit /etc/postfix/master.cf HELO names / append new transport
 *     blocks / add listeners — the companion
 *     `script/deploy-ovh-sender-transport.sh` does that idempotently
 *     over SSH using the same DB-driven assignment list.
 *   - Update PTR / FCrDNS at the OVH control panel — OVH does not expose
 *     PTR mutation through the OVH API region we use today; the script
 *     emits the exact action items needed in the OVH manager web UI.
 *
 * Why MX safety holds: the 8 OVH failover IPs all answer 220 ESMTP on :25
 * (verified 2026-05-09 — banner = mail2.play-777-now.com), so flipping
 * `mail.<domain>` (MX target) to a sibling OVH IP keeps inbound delivery
 * working. Same pattern T-2 used for american777/newfoundland777/canada777.*.
 *
 * Run:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/deploy-t6-dedicated-ips.ts          # dry-run
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/deploy-t6-dedicated-ips.ts --apply  # execute
 */
import { cloudflareService } from "../server/services/cloudflare";
import { loadAssignments } from "./lib/sending-ip-assignments";

const APPLY = process.argv.includes("--apply");

async function main(): Promise<void> {
  console.log(
    `Dedicated-IP rollout — mode=${APPLY ? "APPLY" : "DRY-RUN (use --apply to execute)"}\n`
  );

  const all = await loadAssignments();
  const active = all.filter((a) => a.status === "active");
  const deferred = all.filter((a) => a.status === "deferred");

  if (active.length === 0) {
    console.log("No active assignments found in sending_domains. Nothing to do.\n");
    if (deferred.length > 0) {
      console.log(`Deferred rows (postfix_transport reserved, outbound_ip is NULL):`);
      for (const d of deferred) {
        console.log(`  - ${d.domain}: transport=${d.postfixTransport} port=${d.listenerPort} helo=${d.helo}`);
      }
    }
    process.exit(0);
  }

  let errors = 0;
  const rollback: string[] = [];

  for (const a of active) {
    if (!a.cloudflareZoneId || !a.cloudflareApiToken) {
      console.error(`  [ERR] ${a.domain}: missing Cloudflare zoneId/apiToken in DB`);
      errors++;
      continue;
    }

    const cfg = { zoneId: a.cloudflareZoneId, apiToken: a.cloudflareApiToken };
    const existing = await cloudflareService.listDnsRecords(cfg, "A", a.helo);
    const current = existing[0];

    // Non-null assertion safe: status === "active" implies outboundIp set.
    const targetIp = a.outboundIp!;

    if (current && current.content === targetIp) {
      console.log(`  [skip] ${a.helo} already → ${targetIp}`);
      continue;
    }

    const before = current ? current.content : "(no record)";
    console.log(`  [diff] ${a.helo}  ${before} → ${targetIp}  (transport=${a.postfixTransport})`);

    if (current) {
      rollback.push(
        `  curl -fsS -X PUT https://api.cloudflare.com/client/v4/zones/${cfg.zoneId}/dns_records/${current.id} \\\n` +
          `    -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \\\n` +
          `    -d '{"type":"A","name":"${a.helo}","content":"${current.content}","ttl":${current.ttl},"proxied":${current.proxied}}'`
      );
    }

    if (!APPLY) continue;

    if (current) {
      await cloudflareService.updateDnsRecord(cfg, current.id, {
        type: "A",
        name: a.helo,
        content: targetIp,
        ttl: 300,
        proxied: false,
      });
    } else {
      await cloudflareService.createDnsRecord(cfg, {
        type: "A",
        name: a.helo,
        content: targetIp,
        ttl: 300,
        proxied: false,
      });
    }
    console.log(`  [ok]   ${a.helo} → ${targetIp}`);
  }

  if (deferred.length > 0) {
    console.log(`\nDeferred (no outbound_ip set in sending_domains):`);
    for (const d of deferred) {
      console.log(
        `  - ${d.domain}: transport=${d.postfixTransport} port=${d.listenerPort} helo=${d.helo}\n` +
          `      To activate: provision an OVH failover IP attached to VPS1, then\n` +
          `        UPDATE sending_domains SET outbound_ip='<ip>' WHERE domain='${d.domain}';\n` +
          `      and re-run this script + script/deploy-ovh-sender-transport.sh.`
      );
    }
  }

  console.log(`\nPTR action items (OVH control panel — manual, no API):`);
  for (const a of active) {
    console.log(`  - ${a.outboundIp}: set reverse DNS to ${a.helo}`);
  }

  if (rollback.length && APPLY) {
    console.log("\nRollback (in case of regression — restores prior A record values):");
    for (const c of rollback) console.log(c);
  }

  if (errors > 0) {
    console.error(`\n${errors} error(s) — aborting.`);
    process.exit(1);
  }

  console.log(
    `\nNext: bash script/deploy-ovh-sender-transport.sh   # patches master.cf + sender_transport map + reloads postfix (DB-driven)`
  );
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
