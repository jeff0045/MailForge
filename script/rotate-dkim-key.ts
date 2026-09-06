#!/usr/bin/env tsx
/**
 * T-OVH-52 Phase 1 — stage a new DKIM keypair on a node.
 *
 * Usage:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/rotate-dkim-key.ts <nodeId> [--selector <name>]
 *
 * What it does:
 *   1. Generates an RSA-2048 keypair (PEM, PKCS#8 private + SPKI public).
 *   2. Writes dkim_selector_pending / dkim_private_key_pending /
 *      dkim_rotation_started_at on the node row in a single tx.
 *   3. For every sending_domain that uses this node, publishes a TXT
 *      record at <pending_selector>._domainkey.<domain> via Cloudflare
 *      (uses the per-domain cloudflare_zone_id + cloudflare_api_token).
 *   4. Prints a summary + the next operator step (wait ≥4h, then run
 *      promote-dkim-key.ts).
 *
 * What it does NOT do:
 *   - Touch the active dkim_selector / dkim_private_key (steady-state).
 *   - Auto-promote the pending key. Operator must run promote after
 *     verifying DNS propagation publicly. assembleEmailData dual-signs
 *     in the meantime so neither selector can break delivery.
 *   - Re-run if a rotation is already in flight (would clobber pending).
 *     Run promote or `--force` to clear it explicitly.
 */
import { generateKeyPairSync } from "crypto";
import { db } from "../server/db";
import { nodes, sendingDomains } from "../shared/schema";
import { eq, and } from "drizzle-orm";
import { cloudflareService } from "../server/services/cloudflare";

interface Args { nodeId: number; selector?: string; force: boolean; }
function parseArgs(): Args {
  const a = process.argv.slice(2);
  if (!a.length || a[0] === "--help") {
    console.log("Usage: rotate-dkim-key.ts <nodeId> [--selector <name>] [--force]");
    process.exit(2);
  }
  const nodeId = Number(a[0]);
  if (!Number.isFinite(nodeId) || nodeId <= 0) {
    console.error("ERROR: nodeId must be a positive integer.");
    process.exit(2);
  }
  const out: Args = { nodeId, force: a.includes("--force") };
  const sIdx = a.indexOf("--selector");
  if (sIdx >= 0 && a[sIdx + 1]) out.selector = a[sIdx + 1];
  return out;
}

function generateSelector(nodeId: number): string {
  // Date-based + nodeId-scoped selector. Including nodeId guarantees no
  // two nodes ever stomp on each other's TXT records (each smtp node
  // signs from a disjoint set of sending_domains, but the SELECTOR namespace
  // is shared per-domain). Random suffix + month avoids same-month
  // re-rotation collision on the same node. Format: n<nodeId>r<suffix>_<YYYYMM>.
  const d = new Date();
  const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const suffix = Math.random().toString(36).substring(2, 6);
  return `n${nodeId}r${suffix}_${ym}`;
}

function generateKeypair(): { privatePem: string; publicBase64: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  // DKIM TXT records publish the public key as base64 of the DER SPKI.
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  const publicBase64 = publicDer.toString("base64");
  return { privatePem, publicBase64 };
}

async function main() {
  const args = parseArgs();
  const node = (await db.select().from(nodes).where(eq(nodes.id, args.nodeId)).limit(1))[0];
  if (!node) { console.error(`ERROR: node ${args.nodeId} not found.`); process.exit(3); }
  if (node.type !== "smtp") {
    console.error(`ERROR: node ${args.nodeId} is type=${node.type}; DKIM rotation only applies to smtp nodes.`);
    process.exit(3);
  }
  if (node.dkimSelectorPending && !args.force) {
    console.error(`ERROR: node ${args.nodeId} already has a pending rotation (selector=${node.dkimSelectorPending}, started=${node.dkimRotationStartedAt?.toISOString()}).`);
    console.error("       Run promote-dkim-key.ts to finish it, or pass --force to overwrite.");
    process.exit(3);
  }

  const newSelector = args.selector ?? generateSelector(args.nodeId);
  if (newSelector === node.dkimSelector) {
    console.error(`ERROR: new selector ${newSelector} matches the active selector. Pick a different one.`);
    process.exit(3);
  }
  console.log(`Generating RSA-2048 keypair for node ${node.id} (${node.name ?? "unnamed"})...`);
  const { privatePem, publicBase64 } = generateKeypair();

  // Find every sending_domain that sends through this node — one TXT
  // record per (selector, domain) pair must be published before promote.
  const domains = await db.select().from(sendingDomains).where(eq(sendingDomains.nodeId, args.nodeId));
  const publishable = domains.filter(d => d.cloudflareZoneId && d.cloudflareApiToken);
  const skipped = domains.filter(d => !d.cloudflareZoneId || !d.cloudflareApiToken);
  console.log(`Found ${domains.length} sending_domain(s) on this node; ${publishable.length} publishable to Cloudflare, ${skipped.length} skipped (no CF zone/token).`);
  for (const d of skipped) {
    console.warn(`  ⚠ ${d.domain}: missing cloudflare_zone_id or cloudflare_api_token — operator must publish TXT record manually:`);
    console.warn(`      ${newSelector}._domainkey.${d.domain}  TXT  "v=DKIM1; h=sha256; k=rsa; p=${publicBase64}"`);
  }

  // Stage the pending key BEFORE publishing TXT so a CF failure doesn't
  // leave keys live in DNS that the app can't sign with. If publishing
  // fails partway, dual-sign just adds a sig that nobody can verify yet
  // — harmless until promote checks public DNS.
  await db.update(nodes).set({
    dkimSelectorPending: newSelector,
    dkimPrivateKeyPending: privatePem,
    dkimRotationStartedAt: new Date(),
  }).where(eq(nodes.id, args.nodeId));
  console.log(`Staged pending key on node ${args.nodeId} (selector=${newSelector}).`);

  let cfOk = 0, cfFail = 0;
  for (const d of publishable) {
    try {
      const res = await cloudflareService.setupDkim(
        { zoneId: d.cloudflareZoneId!, apiToken: d.cloudflareApiToken! },
        d.domain,
        { selector: newSelector, publicKey: publicBase64 }
      );
      if (res?.success) {
        console.log(`  ✓ ${d.domain}: TXT published at ${newSelector}._domainkey.${d.domain}`);
        cfOk++;
      } else {
        console.error(`  ✗ ${d.domain}: CF setupDkim returned non-success: ${JSON.stringify(res)}`);
        cfFail++;
      }
    } catch (err) {
      console.error(`  ✗ ${d.domain}: CF publish failed — ${err instanceof Error ? err.message : String(err)}`);
      cfFail++;
    }
  }

  console.log(`\nSummary: ${cfOk} TXT published, ${cfFail} failed, ${skipped.length} manual.`);

  // Architect-flagged MEDIUM (2026-05-15): if every Cloudflare publish
  // failed AND there are no manually-publishable domains either, leaving
  // the pending columns set creates a "rotation in flight" lock that
  // promote will then refuse (TXT not in DNS) — but rotate will also
  // refuse to re-run without --force. Worst of both worlds. Revert the
  // staged pending columns so the next operator attempt is clean. We
  // ONLY revert the pure-CF-fail case; partial success or any manual
  // fallthrough leaves the row alone (operator can finish out-of-band).
  if (publishable.length > 0 && cfOk === 0 && skipped.length === 0) {
    console.error("\nERROR: ALL Cloudflare publishes failed. Reverting staged pending columns to keep the row clean.");
    await db.update(nodes).set({
      dkimSelectorPending: null,
      dkimPrivateKeyPending: null,
      dkimRotationStartedAt: null,
    }).where(eq(nodes.id, args.nodeId));
    console.error("       Pending columns cleared. Fix CF credentials and re-run rotate-dkim-key.ts.");
    process.exit(5);
  }
  if (cfFail > 0) {
    console.error("\nWARN: some Cloudflare publishes failed. Re-run after fixing CF credentials, or publish those TXT records manually.");
  }
  console.log("\nNext steps:");
  console.log(`  1. Wait ≥4 hours for DNS TTL propagation.`);
  console.log(`  2. Verify publicly:  npx tsx script/check-dkim-rotation.ts ${args.nodeId}`);
  console.log(`  3. Promote when all domains resolve:`);
  console.log(`     ALLOW_PROD_DB_FROM_DEV=true npx tsx script/promote-dkim-key.ts ${args.nodeId}`);
  console.log(`\nDuring this window, every outbound mail is dual-signed (active+pending).`);
  process.exit(cfFail > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
