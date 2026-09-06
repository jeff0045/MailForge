#!/usr/bin/env tsx
/**
 * Regression guard for T-OVH-52 Phase 1 (DKIM rotation infrastructure).
 *
 * Verifies:
 *  1. nodes table has the 3 new pending columns (migration applied)
 *  2. Drizzle schema selects the new columns on a real query
 *  3. RSA-2048 keypair generator produces parseable PEM private + base64
 *     SPKI public, and the keypair actually signs/verifies (sanity)
 *  4. assembleEmailData with ONLY active key → 1 DKIM-Signature header
 *  5. assembleEmailData with active + pending → 2 DKIM-Signature headers,
 *     active first, both with valid `b=` field, and BOTH selectors named
 *  6. assembleEmailData with no DKIM creds → 0 DKIM-Signature headers
 *
 * Read-only against prod DB. No nodes are mutated.
 */
import { generateKeyPairSync, createSign, createVerify } from "crypto";
import { db, pool } from "../server/db";
import { nodes } from "../shared/schema";
import { sql, eq } from "drizzle-orm";
import { assembleEmailData } from "../server/providers/smtp";

function genKey(): { privatePem: string; publicBase64: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicBase64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

async function main() {
  let failures = 0;
  const note = (ok: boolean, msg: string) => {
    if (ok) console.log(`  ✓ ${msg}`);
    else { console.error(`  ✗ ${msg}`); failures++; }
  };

  try {
    // (1) Migration applied
    const cols = await db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'nodes'
        AND column_name IN ('dkim_selector_pending','dkim_private_key_pending','dkim_rotation_started_at')
    `);
    const present = (cols as any).rows.map((r: any) => r.column_name).sort();
    note(
      present.length === 3,
      `nodes table has all 3 pending DKIM columns (got ${present.length}: ${present.join(",")})`,
    );

    // (2) Drizzle schema picks them up — select 1 row including the new fields
    const sample = await db.select({
      id: nodes.id,
      sel: nodes.dkimSelector,
      selP: nodes.dkimSelectorPending,
      keyP: nodes.dkimPrivateKeyPending,
      rotAt: nodes.dkimRotationStartedAt,
    }).from(nodes).limit(1);
    note(
      Array.isArray(sample),
      `drizzle select including dkim_*_pending columns succeeded (rows=${sample.length})`,
    );

    // (3) Keypair generator + sign/verify roundtrip
    const k = genKey();
    note(/-----BEGIN PRIVATE KEY-----/.test(k.privatePem), "private key is PEM PKCS#8");
    note(k.publicBase64.length > 200 && k.publicBase64.length < 500, `public key base64 length sane (${k.publicBase64.length})`);
    const signer = createSign("RSA-SHA256"); signer.update("test"); const sig = signer.sign(k.privatePem);
    const verif = createVerify("RSA-SHA256"); verif.update("test");
    note(verif.verify(k.publicPem, sig), "generated keypair signs+verifies");

    // (4) assembleEmailData: active only → 1 sig
    const msg = { from: "alice@foo.com", to: "bob@bar.com", subject: "T", text: "hello" };
    const r1 = assembleEmailData(msg, {
      ehloHost: "mail.foo.com", sendingDomain: "foo.com",
      dkimSelector: "active1", dkimPrivateKey: k.privatePem,
    });
    const sigsR1 = r1.dataBlock.match(/^DKIM-Signature: /gm) || [];
    note(sigsR1.length === 1, `active-only: 1 DKIM-Signature (got ${sigsR1.length})`);
    note(/s=active1/.test(r1.dataBlock), "active-only: contains s=active1");

    // (5) Dual-sign: active + pending → 2 sigs, both selectors named
    const k2 = genKey();
    const r2 = assembleEmailData(msg, {
      ehloHost: "mail.foo.com", sendingDomain: "foo.com",
      dkimSelector: "active1", dkimPrivateKey: k.privatePem,
      dkimSelectorPending: "pending2", dkimPrivateKeyPending: k2.privatePem,
    });
    const sigsR2 = r2.dataBlock.match(/^DKIM-Signature: /gm) || [];
    note(sigsR2.length === 2, `dual-sign: 2 DKIM-Signature (got ${sigsR2.length})`);
    note(/s=active1/.test(r2.dataBlock), "dual-sign: contains s=active1");
    note(/s=pending2/.test(r2.dataBlock), "dual-sign: contains s=pending2");
    // Active must come first (RFC 6376 §3.5: order is informational, but
    // our convention is active-first so triage logs are deterministic).
    const activePos = r2.dataBlock.indexOf("s=active1");
    const pendingPos = r2.dataBlock.indexOf("s=pending2");
    note(activePos < pendingPos, `dual-sign: active appears before pending (${activePos} < ${pendingPos})`);
    // Each sig has a `b=` field with content
    const bValues = (r2.dataBlock.match(/b=[^\s;]+/g) || []).filter(b => b.length > 5);
    note(bValues.length >= 2, `dual-sign: ≥2 non-empty b= fields (got ${bValues.length})`);

    // (6) No DKIM creds → 0 sigs
    const r3 = assembleEmailData(msg, { ehloHost: "mail.foo.com", sendingDomain: "foo.com" });
    const sigsR3 = r3.dataBlock.match(/^DKIM-Signature: /gm) || [];
    note(sigsR3.length === 0, `no creds: 0 DKIM-Signature (got ${sigsR3.length})`);

    // (7) Selector header-injection guard: a selector with CRLF/`;` MUST
    // NOT result in a DKIM-Signature header — assembleEmailData catches
    // the throw and falls through to "no signature" rather than emitting
    // an attacker-controlled header line.
    const malicious = "active1\r\nX-Injected: yes";
    const r4 = assembleEmailData(msg, {
      ehloHost: "mail.foo.com", sendingDomain: "foo.com",
      dkimSelector: malicious, dkimPrivateKey: k.privatePem,
    });
    const sigsR4 = r4.dataBlock.match(/^DKIM-Signature: /gm) || [];
    note(sigsR4.length === 0, `CRLF in selector → 0 DKIM-Signature (got ${sigsR4.length})`);
    note(!/X-Injected: yes/.test(r4.dataBlock), "CRLF in selector does NOT inject X-Injected header");

    // Active malicious + valid pending → only the pending sig survives.
    const r5 = assembleEmailData(msg, {
      ehloHost: "mail.foo.com", sendingDomain: "foo.com",
      dkimSelector: malicious, dkimPrivateKey: k.privatePem,
      dkimSelectorPending: "pending2", dkimPrivateKeyPending: k2.privatePem,
    });
    const sigsR5 = r5.dataBlock.match(/^DKIM-Signature: /gm) || [];
    note(sigsR5.length === 1, `malicious active + valid pending → 1 sig (got ${sigsR5.length})`);
    note(/s=pending2/.test(r5.dataBlock), "malicious active + valid pending → pending survives");

    // (8) Architect-flagged MEDIUM (2026-05-15): promote-dkim-key
    // extractPublicKey must tolerate inner quotes and stop at `;` so a
    // TXT record like `"v=DKIM1; p=ABCDEF" "; s=email"` (multi-string
    // serialization w/ trailing tag) still extracts the right p= value.
    // The function isn't exported (script is a CLI entry-point), so we
    // do a source-level guard: the regex MUST strip quote chars. Don't
    // dynamic-import the script — main() runs at top-level and would
    // process.exit(2) on missing args.
    const fs = await import("fs");
    const promoteSrc = fs.readFileSync(`${process.cwd()}/script/promote-dkim-key.ts`, "utf-8");
    note(/replace\(\/\[\\s"\]\+\/g/.test(promoteSrc),
      "promote-dkim-key.extractPublicKey strips quote chars (defensive)");

    // (9) Architect-flagged MEDIUM (2026-05-15): rotate-dkim-key reverts
    // the staged pending columns when ALL Cloudflare publishes failed AND
    // there are no manual-fallback domains. Source-level guard so the
    // safety branch can't be silently removed.
    const rotateSrc = fs.readFileSync(`${process.cwd()}/script/rotate-dkim-key.ts`, "utf-8");
    note(/publishable\.length > 0 && cfOk === 0 && skipped\.length === 0/.test(rotateSrc),
      "rotate-dkim-key reverts pending cols when all CF publishes fail");
    note(/dkimSelectorPending: null/.test(rotateSrc),
      "rotate-dkim-key revert clears dkimSelectorPending");

    // (10) Architect-flagged MEDIUM (2026-05-15): assembleEmailData logs a
    // CRITICAL line when keys are configured but 0 sigs were produced.
    // Capture stderr by intercepting console.error briefly.
    const realErr = console.error;
    let critFired = false;
    console.error = (...args: any[]) => {
      if (args.some(a => typeof a === "string" && a.includes("[DKIM] CRITICAL"))) critFired = true;
    };
    try {
      assembleEmailData(msg, {
        ehloHost: "mail.foo.com", sendingDomain: "foo.com",
        dkimSelector: "bad\r\nx", dkimPrivateKey: k.privatePem,  // both will throw
        dkimSelectorPending: "alsobad\r\ny", dkimPrivateKeyPending: k2.privatePem,
      });
    } finally {
      console.error = realErr;
    }
    note(critFired, "0-sig with creds present fires [DKIM] CRITICAL log");

  } finally {
    await pool.end();
  }

  if (failures > 0) {
    console.error(`\n✗ test-dkim-rotation: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\n✓ test-dkim-rotation: PASS");
}

main().catch((e) => { console.error(e); process.exit(1); });
