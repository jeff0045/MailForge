/**
 * T-9.5 #4: storage-integrity test — schema-drift detector.
 *
 * Calls ~each storage method against the LIVE prod DB (read-only) and
 * asserts: (a) no exception thrown, (b) result has the expected shape,
 * (c) row counts are sane (not negative, not absurdly large).
 *
 * Catches the class of bug we hit on 2026-05-07: storage code referencing
 * non-existent columns silently returning wrong data. If a column is
 * renamed and storage isn't updated, this test will fail loudly.
 *
 * Run: ALLOW_PROD_DB_FROM_DEV=1 npx tsx script/test-storage-integrity.ts
 */

// dotenv removed: env vars passed via shell

let pass = 0;
let fail = 0;
const failures: Array<{ name: string; err: string }> = [];

async function check(name: string, fn: () => Promise<unknown>, validator?: (r: any) => string | null) {
  try {
    const r = await fn();
    if (validator) {
      const e = validator(r);
      if (e) throw new Error(e);
    }
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail++;
    const msg = err instanceof Error ? err.message : String(err);
    failures.push({ name, err: msg });
    console.log(`  ✗ ${name} — ${msg}`);
  }
}

async function main() {
  console.log("=== storage-integrity ===");

  // Lazy import so the env vars are loaded first
  const { storage } = await import("../server/storage");

  await check("getBrands returns array", () => storage.getBrands(),
    r => Array.isArray(r) ? null : "expected array");

  await check("getCampaigns returns array of valid shape", () => storage.getCampaigns(),
    (r: any[]) => {
      if (!Array.isArray(r)) return "expected array";
      if (r.length === 0) return null;
      const c = r[0];
      const required = ["id", "name", "status", "createdAt"];
      for (const k of required) {
        if (!(k in c)) return `campaign missing key ${k}`;
      }
      return null;
    });

  await check("getNodes returns array with status field", () => storage.getNodes(),
    (r: any[]) => {
      if (!Array.isArray(r)) return "expected array";
      if (r.length > 0 && !("status" in r[0])) return "node missing 'status'";
      return null;
    });

  await check("getDomains returns array with warmupStatus", () => storage.getDomains(),
    (r: any[]) => {
      if (!Array.isArray(r)) return "expected array";
      if (r.length > 0 && !("warmupStatus" in r[0])) return "domain missing 'warmupStatus'";
      return null;
    });

  await check("getRoutingRules returns array", () => storage.getRoutingRules(),
    r => Array.isArray(r) ? null : "expected array");

  await check("getApiKeys returns array", () => storage.getApiKeys(),
    r => Array.isArray(r) ? null : "expected array");

  // Per-brand calculations — guards against the cross-brand 7× inflation bug
  const brands = await storage.getBrands();
  if (brands.length > 0) {
    const b = brands[0];
    await check(`calculateWeeklyHealth(brand=${b.id}) returns sane object`,
      () => (storage as any).calculateWeeklyHealth(b.id, new Date()),
      (r: any) => {
        if (!r || typeof r !== "object") return "expected object";
        if ("emailsSent" in r) {
          const v = r.emailsSent;
          if (typeof v !== "number" || v < 0) return `emailsSent invalid: ${v}`;
          if (v > 10_000_000) return `emailsSent absurdly large: ${v}`;
        }
        return null;
      });

    await check(`getDomainHealthScores(brand=${b.id}) returns array`,
      () => (storage as any).getDomainHealthScores(b.id),
      (r: any) => Array.isArray(r) ? null : "expected array");
  }

  // Suppression presence
  await check("getSuppressions returns array", () => storage.getSuppressions(),
    r => Array.isArray(r) ? null : "expected array");

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  • ${f.name}: ${f.err}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
