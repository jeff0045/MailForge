/**
 * One-shot remediation for the DAILY-MATRIX DEPOSITOR 90-DAY NON-BLOCK RULE.
 *
 * Reinstates depositors (deposit_count >= 1) that were wrongly removed from the
 * Daily Matrix by synthetic `engagement_sunset` suppression while still INSIDE the
 * 90-day protection window. The violator set is computed with the SAME engagement
 * definition as the live guard (server/utils/depositor-sunset.ts): last genuine
 * (non-bot) open/click, falling back to created_at when never engaged.
 *
 * For each violator:
 *   - delete their `engagement_sunset` suppression row(s)
 *   - restore contacts.status 'inactive' -> 'active' (the nightly cron sets inactive)
 *
 * Real bounces, complaints, unsubscribes, and depositors with 90+ days of zero opens
 * are intentionally LEFT SUPPRESSED — they are not violations.
 *
 * IMPORTANT — run order: deploy the code fix to OVH FIRST. If you reinstate while the
 * old code is still live, the next nightly engagement cron (or a normal-priority send)
 * will immediately re-suppress these depositors.
 *
 * Usage:
 *   # preview only (no writes):
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/reinstate-depositor-daily-matrix.ts
 *   # execute the remediation:
 *   ALLOW_PROD_DB_FROM_DEV=true npx tsx script/reinstate-depositor-daily-matrix.ts --commit
 */
import { pool } from "../server/db";
import { GENUINE_ENGAGEMENT_EVENT_SQL } from "../server/utils/depositor-sunset";

const COMMIT = process.argv.includes("--commit");

async function main() {
  // Violators = the inverse of DEPOSITOR_SUNSET_SQL_GUARD: depositors STILL inside the
  // 90-day window (anchor > NOW()-90d) that were nonetheless engagement_sunset-suppressed.
  // Engagement predicate is the shared single source of truth so this matches the live guard.
  const violatorSql = `
    WITH last_engagement AS (
      SELECT e.contact_id, MAX(e.timestamp) AS last_engaged_at
      FROM events e
      WHERE (${GENUINE_ENGAGEMENT_EVENT_SQL})
        AND e.contact_id IS NOT NULL
      GROUP BY e.contact_id
    )
    SELECT DISTINCT c.id, LOWER(c.email) AS email, c.status
    FROM suppression s
    JOIN contacts c ON LOWER(c.email) = LOWER(s.email)
    LEFT JOIN last_engagement le ON le.contact_id = c.id
    WHERE c.deposit_count >= 1
      AND s.reason = 'engagement_sunset'
      AND COALESCE(le.last_engaged_at, c.created_at) > NOW() - INTERVAL '90 days'
  `;

  const { rows: violators } = await pool.query(violatorSql);
  const ids = violators.map((r: any) => r.id as number);
  const emails = Array.from(new Set(violators.map((r: any) => (r.email as string).toLowerCase())));
  const inactiveCount = violators.filter((r: any) => r.status === "inactive").length;

  console.log("DAILY-MATRIX depositor reinstatement");
  console.log("  mode:", COMMIT ? "COMMIT (writing)" : "DRY-RUN (no writes)");
  console.log("  violator depositors (inside 90-day window, engagement_sunset):", ids.length);
  console.log("  distinct emails to clear from suppression:", emails.length);
  console.log("  contacts to restore inactive -> active:", inactiveCount);

  if (!COMMIT) {
    console.log("\nDry run complete. Re-run with --commit to apply (deploy the code fix to OVH first).");
    await pool.end();
    process.exit(0);
  }

  if (ids.length === 0) {
    console.log("\nNothing to reinstate.");
    await pool.end();
    process.exit(0);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const del = await client.query(
      `DELETE FROM suppression WHERE reason = 'engagement_sunset' AND LOWER(email) = ANY($1::text[])`,
      [emails],
    );
    const upd = await client.query(
      `UPDATE contacts SET status = 'active' WHERE id = ANY($1::int[]) AND status = 'inactive'`,
      [ids],
    );
    await client.query("COMMIT");
    console.log("\nCOMMITTED:");
    console.log("  suppression rows deleted:", del.rowCount);
    console.log("  contacts restored to active:", upd.rowCount);
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("\nROLLED BACK:", e instanceof Error ? e.message : String(e));
    client.release();
    await pool.end();
    process.exit(1);
  }
  client.release();
  await pool.end();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
