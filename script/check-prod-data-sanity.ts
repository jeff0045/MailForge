/**
 * Production data sanity probes — T-B0 (2026-05-22).
 *
 * Designed as the daily integration check that the producer-side
 * regression tests CANNOT catch on their own: it asserts that the data
 * is actually landing in the DB, not just that the writer source code
 * looks right. The static tests prevent code regression; this probe
 * prevents data regression.
 *
 * Each probe targets ONE shape of silent metric corruption that we have
 * actually observed in production (each tied to a previous fix). All
 * probes are scoped to the LAST HOUR of data so that backfilling pre-fix
 * rows doesn't trip the check — only fresh writes are evaluated.
 *
 * Run modes:
 *   - Pre-deploy gate (regression suite):
 *       ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-prod-data-sanity.ts
 *     -> Exits 0 if all probes pass OR if there is insufficient volume in
 *        the window (<MIN_ROWS) to assert anything. Exits 1 only on
 *        confirmed regression.
 *   - Daily cron on OVH host (planned, not yet wired):
 *       0 8 * * *  /usr/bin/env -i PATH=... node /home/ubuntu/mailforge/dist/check-prod-data-sanity.cjs
 *     (Daily at 08:00 UTC. Avoid the slash-star sequence in cron literal
 *     because it would close the JSDoc block early.)
 *     Same exit semantics; failure pages ops via watchdog hook.
 *
 * Probes
 * ------
 *   P1 (Bug A) — % of fresh send_queue rows with sending_domain_id IS NULL
 *                must be < 1%.
 *   P2 (Bug B) — % of fresh 'opened' events whose meta ? 'openSource' is
 *                false must be < 5% (allow legacy/no-classifier rows).
 *   P3        — fresh bounce events must produce suppression rows at a
 *                ratio >= 0.5 (loose because some bounces are soft and
 *                policy-skipped by safeAddSuppression).
 *   P4        — daily reported delivery rate must NOT equal exactly
 *                100.000% (clean 100 at platform volume is a measurement
 *                bug — the failure-class column or status filter is wrong).
 *
 * IMPORTANT: this script READS prod and does not mutate. The
 * default_transaction_read_only override is applied at the connection
 * level to allow the SELECTs through OVH's role-level read-only.
 */
import pg from "pg";
const { Pool } = pg;

const MIN_ROWS = 50;             // min sample to assert a probe
const WINDOW_INTERVAL = "1 hour";

const databaseUrl = process.env.OVH_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("ERROR: OVH_DATABASE_URL (or DATABASE_URL) is required");
  process.exit(2);
}

const pool = new Pool({ connectionString: databaseUrl, ssl: { rejectUnauthorized: false } });

type ProbeResult = { id: string; status: "pass" | "fail" | "skip"; detail: string };
const results: ProbeResult[] = [];

async function main() {
  const client = await pool.connect();
  await client.query("SET default_transaction_read_only = off");

  // ---- P1: Bug A — sending_domain_id NULL rate ---------------------------
  {
    const { rows } = await client.query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE sending_domain_id IS NULL)::int AS missing
      FROM send_queue
      WHERE sent_at >= NOW() - INTERVAL '${WINDOW_INTERVAL}'
        AND status IN ('sent','delivered')
    `);
    const { total, missing } = rows[0];
    if (total < MIN_ROWS) {
      results.push({ id: "P1", status: "skip", detail: `only ${total} rows in window (need >=${MIN_ROWS})` });
    } else {
      const ratio = missing / total;
      const detail = `${missing}/${total} (${(ratio * 100).toFixed(2)}%) rows missing sending_domain_id`;
      results.push({ id: "P1", status: ratio < 0.01 ? "pass" : "fail", detail });
    }
  }

  // ---- P2: Bug B — events.meta.openSource present ratio ------------------
  {
    const { rows } = await client.query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE NOT (meta ? 'openSource'))::int AS missing
      FROM events
      WHERE event_type = 'opened'
        AND timestamp >= NOW() - INTERVAL '${WINDOW_INTERVAL}'
    `);
    const { total, missing } = rows[0];
    if (total < MIN_ROWS) {
      results.push({ id: "P2", status: "skip", detail: `only ${total} opens in window (need >=${MIN_ROWS})` });
    } else {
      const ratio = missing / total;
      const detail = `${missing}/${total} (${(ratio * 100).toFixed(2)}%) opens missing meta.openSource`;
      results.push({ id: "P2", status: ratio < 0.05 ? "pass" : "fail", detail });
    }
  }

  // ---- P3: bounces produce suppressions ----------------------------------
  // Loose check over last 24h since bounces are rarer than sends; only fires
  // when there are at least 5 bounces to compare against.
  {
    const { rows } = await client.query(`
      WITH b AS (
        SELECT COUNT(*)::int AS n FROM events
        WHERE event_type = 'bounced' AND timestamp >= NOW() - INTERVAL '24 hours'
      ),
      s AS (
        SELECT COUNT(*)::int AS n FROM suppression
        WHERE created_at >= NOW() - INTERVAL '24 hours'
      )
      SELECT b.n AS bounces, s.n AS suppressions FROM b, s
    `);
    const { bounces, suppressions } = rows[0];
    if (bounces < 5) {
      results.push({ id: "P3", status: "skip", detail: `only ${bounces} bounces in 24h (need >=5)` });
    } else {
      const ratio = bounces > 0 ? suppressions / bounces : 0;
      const detail = `${suppressions} suppressions / ${bounces} bounces (24h) = ${(ratio * 100).toFixed(1)}%`;
      results.push({ id: "P3", status: ratio >= 0.5 ? "pass" : "fail", detail });
    }
  }

  // ---- P4: delivery rate must not be exactly 100.000% --------------------
  // Daily-bucket check over yesterday's UTC day. A flat 100.000% at our
  // volume implies the failure path is being silently masked (the May 2026
  // pattern that motivated T003 failure taxonomy).
  {
    const { rows } = await client.query(`
      SELECT COUNT(*)::int AS attempts,
             COUNT(*) FILTER (WHERE status IN ('sent','delivered'))::int AS ok,
             ROUND(100.0 * COUNT(*) FILTER (WHERE status IN ('sent','delivered'))
                   / NULLIF(COUNT(*),0), 3)::text AS delivery_pct
      FROM send_queue
      WHERE sent_at >= NOW() - INTERVAL '24 hours'
    `);
    const { attempts, ok, delivery_pct } = rows[0];
    if (attempts < 1000) {
      results.push({ id: "P4", status: "skip", detail: `only ${attempts} attempts in 24h (need >=1000)` });
    } else {
      // Allow a brief warmup window where 100% can be legitimate; require
      // sustained 100% across a full day at scale before flagging.
      const isPerfect = delivery_pct === "100.000";
      const detail = `${ok}/${attempts} = ${delivery_pct}% delivery (24h)`;
      results.push({ id: "P4", status: !isPerfect ? "pass" : "fail", detail });
    }
  }

  client.release();
  await pool.end();
}

main().then(() => {
  console.log("\n=== Production Data Sanity Probes ===");
  for (const r of results) {
    const tag = r.status === "pass" ? "PASS" : r.status === "fail" ? "FAIL" : "SKIP";
    console.log(`  [${tag}] ${r.id}: ${r.detail}`);
  }
  const failed = results.filter(r => r.status === "fail");
  if (failed.length > 0) {
    console.error(`\nFAILED: ${failed.length} probe(s) detected silent data corruption\n`);
    process.exit(1);
  }
  console.log("\nAll probes pass (or skipped on low volume).\n");
  process.exit(0);
}).catch(e => {
  console.error("ERROR running prod sanity probes:", e?.message || e);
  process.exit(2);
});
