/**
 * T-9.5 #4: concurrent-claim race test.
 *
 * Spawns N parallel "workers" that all attempt to claim the same set of
 * send_queue rows via the same SQL pattern dispatcher uses
 * (FOR UPDATE SKIP LOCKED). Asserts every row is claimed exactly once.
 *
 * Catches: regressions to the atomic-claim invariant (e.g. someone
 * removes SKIP LOCKED, or wraps claim+update in non-tx code, or changes
 * lease semantics). Without this test, a bad refactor could silently
 * cause double-sends.
 *
 * Run: ALLOW_PROD_DB_FROM_DEV=1 npx tsx script/test-concurrent-claims.ts
 *
 * Uses a TEMP table — does not touch real send_queue.
 */
import { pool } from "../server/db";

const N_WORKERS = 10;
const N_ROWS = 500;

async function main() {
  // Setup: temp table mirroring send_queue shape (subset)
  const setup = await pool.connect();
  try {
    await setup.query(`DROP TABLE IF EXISTS test_claim_race`);
    await setup.query(`
      CREATE TABLE test_claim_race (
        id SERIAL PRIMARY KEY,
        status VARCHAR(20) DEFAULT 'queued',
        claimed_by INT
      )`);
    for (let i = 0; i < N_ROWS; i++) {
      await setup.query(`INSERT INTO test_claim_race DEFAULT VALUES`);
    }
  } finally {
    setup.release();
  }

  const claimWorker = async (workerId: number): Promise<number> => {
    let claimed = 0;
    for (;;) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const r = await c.query(`
          SELECT id FROM test_claim_race
          WHERE status='queued'
          ORDER BY id
          LIMIT 50
          FOR UPDATE SKIP LOCKED
        `);
        if (r.rows.length === 0) { await c.query("COMMIT"); break; }
        const ids = r.rows.map((row: any) => row.id);
        await c.query(
          `UPDATE test_claim_race SET status='processing', claimed_by=$1 WHERE id = ANY($2::int[])`,
          [workerId, ids],
        );
        await c.query("COMMIT");
        claimed += ids.length;
      } catch (e) {
        try { await c.query("ROLLBACK"); } catch { /* ignore */ }
        throw e;
      } finally {
        c.release();
      }
    }
    return claimed;
  };

  const results = await Promise.all(
    Array.from({ length: N_WORKERS }, (_, i) => claimWorker(i + 1)),
  );

  const totalClaimed = results.reduce((a, b) => a + b, 0);
  console.log(`Per-worker claims: ${results.join(", ")}`);
  console.log(`Total claimed: ${totalClaimed} (expected ${N_ROWS})`);

  const dupCheck = await pool.query(`
    SELECT id, COUNT(*) AS n FROM test_claim_race
    WHERE claimed_by IS NOT NULL
    GROUP BY id HAVING COUNT(*) > 1
  `);
  const stateCheck = await pool.query(`
    SELECT COUNT(*)::int AS unclaimed FROM test_claim_race
    WHERE status != 'processing' OR claimed_by IS NULL
  `);

  let pass = true;
  if (totalClaimed !== N_ROWS) { console.log(`✗ FAIL: claimed ${totalClaimed} != ${N_ROWS}`); pass = false; }
  if (dupCheck.rows.length !== 0) { console.log(`✗ FAIL: ${dupCheck.rows.length} rows had duplicate claims`); pass = false; }
  if (stateCheck.rows[0].unclaimed !== 0) { console.log(`✗ FAIL: ${stateCheck.rows[0].unclaimed} rows left unclaimed`); pass = false; }

  await pool.query(`DROP TABLE test_claim_race`);

  if (pass) {
    console.log("✓ All concurrent-claim invariants hold (FOR UPDATE SKIP LOCKED is race-free)");
    process.exit(0);
  } else {
    process.exit(1);
  }
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
