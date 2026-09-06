#!/usr/bin/env tsx
/**
 * Regression guard for Audit fix #5 (Qwen3-Max 2026-05-13).
 *
 * The /api/nodes and /api/nodes/:id endpoints used to return raw node rows
 * including the SMTP `password`, the provider `api_key`, and the
 * `dkim_private_key`. Anyone with admin access (or a leaked session) could
 * dump every credential for the entire sending fleet.
 *
 * This test re-introduces the bug by inserting a sentinel node, calling both
 * endpoints with admin auth, and asserting the raw secret strings are
 * **never** present in the JSON body. It also asserts the boolean flags
 * (`hasPassword`, `hasApiKey`, `hasDkimPrivateKey`) replace them.
 *
 * Set ALLOW_PROD_DB_FROM_DEV=true to run against prod (uses isolated cleanup).
 */
import { db, pool } from "../server/db";
import { nodes } from "../shared/schema";
import { eq, sql } from "drizzle-orm";

const SENTINEL_PASSWORD = "TEST_SECRET_PW_" + Math.random().toString(36).slice(2, 12);
const SENTINEL_API_KEY = "TEST_SECRET_AK_" + Math.random().toString(36).slice(2, 12);
const SENTINEL_DKIM = "-----BEGIN PRIVATE KEY-----\nTEST_SECRET_DKIM_" + Math.random().toString(36).slice(2, 12) + "\n-----END PRIVATE KEY-----";
const SENTINEL_NAME = "regression-secret-redaction-" + Date.now();

const PORT = process.env.PORT || "5000";
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_PW = process.env.ADMIN_PASSWORD || "";

async function loginAdmin(): Promise<string> {
  if (!ADMIN_PW) throw new Error("ADMIN_PASSWORD must be set to run this test");
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: ADMIN_PW }),
  });
  if (!r.ok) throw new Error(`login failed: ${r.status} ${await r.text()}`);
  const cookie = r.headers.get("set-cookie");
  if (!cookie) throw new Error("no session cookie returned");
  return cookie.split(";")[0];
}

async function main() {
  console.log("→ inserting sentinel node");
  const [inserted] = await db.insert(nodes).values({
    name: SENTINEL_NAME,
    type: "smtp",
    host: "127.0.0.1",
    port: 25,
    username: "test",
    password: SENTINEL_PASSWORD,
    apiKey: SENTINEL_API_KEY,
    dkimPrivateKey: SENTINEL_DKIM,
    status: "paused",
  } as any).returning({ id: nodes.id });
  const id = inserted.id;
  console.log(`  inserted node id=${id}`);

  let failures = 0;
  try {
    const cookie = await loginAdmin();
    const headers = { Cookie: cookie };

    for (const path of [`/api/nodes`, `/api/nodes/${id}`]) {
      const r = await fetch(`${BASE}${path}`, { headers });
      if (!r.ok) { console.error(`  ✗ ${path} → HTTP ${r.status}`); failures++; continue; }
      const body = await r.text();
      const leaks: string[] = [];
      if (body.includes(SENTINEL_PASSWORD)) leaks.push("password");
      if (body.includes(SENTINEL_API_KEY))  leaks.push("apiKey");
      if (body.includes(SENTINEL_DKIM))     leaks.push("dkimPrivateKey");
      if (body.includes("BEGIN PRIVATE KEY")) leaks.push("dkim PEM marker");
      if (leaks.length > 0) {
        console.error(`  ✗ ${path} LEAKED: ${leaks.join(", ")}`);
        failures++;
      } else {
        console.log(`  ✓ ${path} no secrets in body`);
      }
      // Assert sanitizer flags are present
      const json = JSON.parse(body);
      const item = Array.isArray(json) ? json.find((n: any) => n.id === id) : json;
      if (!item) { console.error(`  ✗ ${path} sentinel node not found in response`); failures++; continue; }
      for (const flag of ["hasPassword", "hasApiKey", "hasDkimPrivateKey"]) {
        if (!(flag in item)) { console.error(`  ✗ ${path} missing flag: ${flag}`); failures++; }
      }
      if (item.hasPassword !== true)       { console.error(`  ✗ ${path} hasPassword should be true`); failures++; }
      if (item.hasApiKey !== true)         { console.error(`  ✗ ${path} hasApiKey should be true`); failures++; }
      if (item.hasDkimPrivateKey !== true) { console.error(`  ✗ ${path} hasDkimPrivateKey should be true`); failures++; }
    }
  } finally {
    console.log("→ cleaning up sentinel node");
    await db.delete(nodes).where(eq(nodes.id, id));
    await pool.end();
  }

  if (failures > 0) {
    console.error(`\n✗ test-node-secret-redaction: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\n✓ test-node-secret-redaction: PASS");
}

main().catch((e) => { console.error(e); process.exit(1); });
