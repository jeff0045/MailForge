/**
 * T-9.5 #4: event-inbox processor test.
 *
 * Inserts N rows into event_inbox, runs the processor once, and asserts
 * each row landed in events with status='processed' in the inbox.
 *
 * Run: ALLOW_PROD_DB_FROM_DEV=1 npx tsx script/test-event-inbox.ts
 */
import { pool } from "../server/db";
import { randomBytes } from "crypto";

// events.event_type has a CHECK constraint — use a valid value and
// distinguish test rows by a unique marker in meta.
const TEST_TYPE = "opened";
const MARKER = `inbox_test_${randomBytes(8).toString("hex")}`;
const STARTED_AT = new Date();
const N = 25;

async function main() {
  for (let i = 0; i < N; i++) {
    await pool.query(`
      INSERT INTO event_inbox (event_type, provider, meta)
      VALUES ($1, 'test', $2::jsonb)
    `, [TEST_TYPE, JSON.stringify({ seq: i, marker: MARKER })]);
  }

  const procMod = await import("../server/services/event-inbox-processor");
  procMod.startEventInboxProcessor(pool);
  // Wait for boot-time runOnce (3s setTimeout in the processor) + buffer
  await new Promise(r => setTimeout(r, 6000));
  await procMod.stopEventInboxProcessor();

  const inboxRows = await pool.query(
    `SELECT status, COUNT(*)::int AS n
       FROM event_inbox
      WHERE received_at >= $2 AND meta->>'marker' = $1
      GROUP BY status`,
    [MARKER, STARTED_AT],
  );
  const eventsRow = await pool.query(
    `SELECT COUNT(*)::int AS n
       FROM events
      WHERE event_type = $3 AND timestamp >= $2 AND meta->>'marker' = $1`,
    [MARKER, STARTED_AT, TEST_TYPE],
  );

  let pass = true;
  const eventsN = eventsRow.rows[0].n;
  if (eventsN !== N) {
    console.log(`✗ FAIL: events table has ${eventsN}/${N} rows`);
    pass = false;
  } else {
    console.log(`✓ events table received all ${N} rows`);
  }
  const processed = inboxRows.rows.find((r: any) => r.status === "processed");
  if (!processed || processed.n !== N) {
    console.log(`✗ FAIL: event_inbox has ${processed?.n ?? 0}/${N} processed (state: ${JSON.stringify(inboxRows.rows)})`);
    pass = false;
  } else {
    console.log(`✓ event_inbox marked all ${N} rows as 'processed'`);
  }

  await pool.query(
    `DELETE FROM events
      WHERE event_type = $3 AND timestamp >= $2 AND meta->>'marker' = $1`,
    [MARKER, STARTED_AT, TEST_TYPE],
  );
  await pool.query(
    `DELETE FROM event_inbox WHERE received_at >= $2 AND meta->>'marker' = $1`,
    [MARKER, STARTED_AT],
  );

  process.exit(pass ? 0 : 1);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
