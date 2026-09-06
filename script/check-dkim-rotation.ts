#!/usr/bin/env tsx
/**
 * T-OVH-52 Phase 1 — read-only DKIM rotation health check.
 *
 * Usage:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-dkim-rotation.ts [nodeId]
 *
 * If nodeId is omitted, checks every smtp node with a non-null
 * dkim_selector. For each node + each sending_domain on that node,
 * resolves the active selector's TXT and (if a rotation is in flight)
 * the pending selector's TXT. Reports OK / MISSING / MALFORMED per pair.
 *
 * Exits non-zero if any active selector is missing or malformed (this
 * is a real outage — every send is failing DKIM). Pending-missing is a
 * warning, not an error (the rotation just hasn't propagated yet).
 */
import { promises as dns } from "dns";
import { db } from "../server/db";
import { nodes, sendingDomains } from "../shared/schema";
import { eq, isNotNull, and } from "drizzle-orm";

async function resolveTxt(name: string): Promise<string[]> {
  try {
    const records = await dns.resolveTxt(name);
    return records.map(r => r.join(""));
  } catch { return []; }
}

function classify(records: string[]): "ok" | "missing" | "malformed" {
  if (records.length === 0) return "missing";
  const valid = records.find(r => /v=DKIM1/i.test(r) && /p=[A-Za-z0-9+/=]+/.test(r));
  return valid ? "ok" : "malformed";
}

async function main() {
  const arg = process.argv[2];
  const filter = arg ? eq(nodes.id, Number(arg)) : isNotNull(nodes.dkimSelector);
  const ns = await db.select().from(nodes).where(and(eq(nodes.type, "smtp"), filter));
  if (ns.length === 0) { console.log("No smtp nodes match filter."); process.exit(0); }

  let activeFail = 0;
  let pendingWarn = 0;

  for (const n of ns) {
    const ds = await db.select().from(sendingDomains).where(eq(sendingDomains.nodeId, n.id));
    console.log(`\n=== node ${n.id} (${n.name ?? "unnamed"}) — active=${n.dkimSelector ?? "(none)"}${n.dkimSelectorPending ? `, pending=${n.dkimSelectorPending}` : ""} ===`);
    if (ds.length === 0) { console.log("  (no sending_domains on this node)"); continue; }
    for (const d of ds) {
      if (n.dkimSelector) {
        const name = `${n.dkimSelector}._domainkey.${d.domain}`;
        const recs = await resolveTxt(name);
        const status = classify(recs);
        const tag = status === "ok" ? "✓" : "✗";
        console.log(`  ${tag} active  ${d.domain.padEnd(28)} ${name}: ${status}`);
        if (status !== "ok") activeFail++;
      }
      if (n.dkimSelectorPending) {
        const name = `${n.dkimSelectorPending}._domainkey.${d.domain}`;
        const recs = await resolveTxt(name);
        const status = classify(recs);
        const tag = status === "ok" ? "✓" : "⚠";
        console.log(`  ${tag} pending ${d.domain.padEnd(28)} ${name}: ${status}`);
        if (status !== "ok") pendingWarn++;
      }
    }
  }

  console.log(`\n=== Summary: ${activeFail} active failure(s), ${pendingWarn} pending warning(s) ===`);
  process.exit(activeFail > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
