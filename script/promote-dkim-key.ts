#!/usr/bin/env tsx
/**
 * T-OVH-52 Phase 1 — promote a staged DKIM key after public DNS verifies.
 *
 * Usage:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/promote-dkim-key.ts <nodeId> [--min-age-hours N] [--skip-dns]
 *
 * Defaults:
 *   --min-age-hours 4   Refuse to promote if dkim_rotation_started_at is younger.
 *                       (DNS TTL safety — most CF zones default to 1h, but
 *                       resolvers cache stale NXDOMAINs longer.)
 *   --skip-dns          Skip the public TXT resolution check. Use only if
 *                       you've verified manually with `dig +short TXT
 *                       <selector>._domainkey.<domain>` on multiple resolvers.
 *
 * What it does:
 *   1. Loads node + every sending_domain on that node.
 *   2. (Unless --skip-dns) dns.resolveTxt for each
 *      <pending_selector>._domainkey.<domain>; the public key fragment from
 *      the staged TXT must appear in the resolved record. Any missing/
 *      mismatching domain blocks promotion (exit 4).
 *   3. In a single SQL update: dkim_selector ← pending, dkim_private_key
 *      ← pending, clear all 3 pending columns.
 *   4. Logs to audit_log if storage exposes it.
 *
 * Safety:
 *   - This is the moment of cutover; until this runs, every send is
 *     dual-signed. After this runs, the OLD selector's TXT record is
 *     still live in DNS but no longer used — operator should remove it
 *     after another 24h to keep DNS tidy.
 */
import { promises as dns } from "dns";
import { createPrivateKey, createPublicKey } from "crypto";
import { db, pool } from "../server/db";
import { nodes, sendingDomains } from "../shared/schema";
import { eq } from "drizzle-orm";

/** Extract the base64 public key from a DKIM TXT record body. */
function extractPublicKey(txt: string): string | null {
  // Tag-value list per RFC 6376 §3.2; whitespace is significant only as
  // a separator. Defensive normalization (architect-flagged MEDIUM,
  // 2026-05-15): some resolvers/CF UIs leave embedded `"` quote chars
  // from the multi-string serialization, and a stale TXT record may
  // have stray `;` inside the p= tag from manual editing. Node's
  // dns.resolveTxt() already strips OUTER quotes when joining 255-char
  // chunks, but inner quotes can still appear. Strip whitespace +
  // any quote chars before matching — the base64 alphabet
  // [A-Za-z0-9+/=] is closed under this, so legitimate keys are
  // unaffected. Then stop at the first non-base64 char (e.g. `;` or
  // end-of-string), which preserves correctness when the record has
  // a trailing tag like `; s=email`.
  const flat = txt.replace(/[\s"]+/g, "");
  const m = flat.match(/p=([A-Za-z0-9+/=]+)/);
  return m ? m[1] : null;
}

/** Derive the DKIM-format (DER SPKI base64) public key from a PEM private key. */
function derivePublicBase64(privatePem: string): string {
  const priv = createPrivateKey(privatePem);
  const pub = createPublicKey(priv);
  return pub.export({ format: "der", type: "spki" }).toString("base64");
}

interface Args { nodeId: number; minAgeHours: number; skipDns: boolean; }
function parseArgs(): Args {
  const a = process.argv.slice(2);
  if (!a.length || a[0] === "--help") {
    console.log("Usage: promote-dkim-key.ts <nodeId> [--min-age-hours N] [--skip-dns]");
    process.exit(2);
  }
  const nodeId = Number(a[0]);
  if (!Number.isFinite(nodeId) || nodeId <= 0) {
    console.error("ERROR: nodeId must be a positive integer.");
    process.exit(2);
  }
  let minAgeHours = 4;
  const idx = a.indexOf("--min-age-hours");
  if (idx >= 0 && a[idx + 1]) minAgeHours = Math.max(0, Number(a[idx + 1]));
  return { nodeId, minAgeHours, skipDns: a.includes("--skip-dns") };
}

async function resolveTxtSafe(name: string): Promise<string[]> {
  try {
    const records = await dns.resolveTxt(name);
    return records.map(r => r.join(""));
  } catch (e) {
    return [];
  }
}

async function main() {
  const args = parseArgs();
  const node = (await db.select().from(nodes).where(eq(nodes.id, args.nodeId)).limit(1))[0];
  if (!node) { console.error(`ERROR: node ${args.nodeId} not found.`); process.exit(3); }
  if (!node.dkimSelectorPending || !node.dkimPrivateKeyPending) {
    console.error(`ERROR: node ${args.nodeId} has no pending rotation. Run rotate-dkim-key.ts first.`);
    process.exit(3);
  }
  if (!node.dkimRotationStartedAt) {
    console.error(`ERROR: node ${args.nodeId} has pending key but no dkim_rotation_started_at — refuse to promote.`);
    process.exit(3);
  }
  const ageMs = Date.now() - node.dkimRotationStartedAt.getTime();
  const ageHours = ageMs / 3600_000;
  if (ageHours < args.minAgeHours) {
    console.error(`ERROR: rotation only ${ageHours.toFixed(2)}h old — minimum is ${args.minAgeHours}h. Pass --min-age-hours 0 to override.`);
    process.exit(3);
  }
  console.log(`Node ${args.nodeId}: pending selector=${node.dkimSelectorPending}, age=${ageHours.toFixed(1)}h.`);

  const domains = await db.select().from(sendingDomains).where(eq(sendingDomains.nodeId, args.nodeId));
  console.log(`Found ${domains.length} sending_domain(s) on this node.`);

  // Architect-flagged MEDIUM: derive the expected public key from the
  // staged private key and byte-compare against the resolved p= value.
  // A loose v=DKIM1 + p=<non-empty> match would falsely promote when a
  // stale OLD selector record happens to share the pending name (e.g.
  // an aborted prior rotation), causing total DKIM outage post-promote.
  const expectedPubB64 = derivePublicBase64(node.dkimPrivateKeyPending);
  console.log(`Expected public key (first 24 chars): ${expectedPubB64.substring(0, 24)}...`);

  if (!args.skipDns) {
    let missing = 0;
    let mismatch = 0;
    for (const d of domains) {
      const name = `${node.dkimSelectorPending}._domainkey.${d.domain}`;
      const records = await resolveTxtSafe(name);
      let resolved: string | null = null;
      for (const r of records) {
        if (!/v=DKIM1/i.test(r)) continue;
        const pub = extractPublicKey(r);
        if (pub) { resolved = pub; break; }
      }
      if (!resolved) {
        console.error(`  ✗ ${d.domain}: NO valid TXT record at ${name}`);
        missing++;
      } else if (resolved !== expectedPubB64) {
        console.error(`  ✗ ${d.domain}: TXT at ${name} has WRONG public key (resolved ${resolved.substring(0,24)}... expected ${expectedPubB64.substring(0,24)}...)`);
        mismatch++;
      } else {
        console.log(`  ✓ ${d.domain}: TXT at ${name} matches staged key`);
      }
    }
    if (missing + mismatch > 0) {
      console.error(`\nERROR: ${missing} missing, ${mismatch} mismatched TXT record(s). Refusing to promote.`);
      console.error("       Wait longer for propagation, fix CF publishes manually, or pass --skip-dns if verified out of band.");
      process.exit(4);
    }
  } else {
    console.warn("Skipping public DNS verification (--skip-dns).");
  }

  // Atomic cutover + audit_log write in a single transaction.
  // audit_log shape (per prod schema): user_id, action, object_type,
  // object_id, before_state jsonb, after_state jsonb, ip_address, created_at.
  // We don't have a user session here (CLI), so user_id=NULL and
  // ip_address='cli:promote-dkim-key' encodes provenance.
  await pool.query("BEGIN");
  try {
    await pool.query(
      `UPDATE nodes
         SET dkim_selector = $1, dkim_private_key = $2,
             dkim_selector_pending = NULL, dkim_private_key_pending = NULL,
             dkim_rotation_started_at = NULL
       WHERE id = $3`,
      [node.dkimSelectorPending, node.dkimPrivateKeyPending, args.nodeId]
    );
    await pool.query(
      `INSERT INTO audit_log (user_id, action, object_type, object_id, before_state, after_state, ip_address, created_at)
       VALUES (NULL, $1, $2, $3, $4, $5, $6, NOW())`,
      [
        "dkim_promote",
        "node",
        args.nodeId,
        JSON.stringify({ dkimSelector: node.dkimSelector }),
        JSON.stringify({ dkimSelector: node.dkimSelectorPending, rotationAgeHours: Number(ageHours.toFixed(2)) }),
        "cli:promote-dkim-key",
      ]
    );
    await pool.query("COMMIT");
  } catch (err) {
    await pool.query("ROLLBACK").catch(() => {});
    throw err;
  }

  console.log(`\n✓ Promoted: node ${args.nodeId} active selector is now ${node.dkimSelectorPending}.`);
  console.log(`  Old selector ${node.dkimSelector ?? "(none)"} is no longer used; remove its TXT record after ≥24h.`);
  await pool.end();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
