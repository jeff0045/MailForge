/**
 * T-9.5 #4: webhook idempotency test.
 *
 * Replays the same webhook event 5 times via the recordWebhookEventOnce
 * dedup helper and asserts exactly one row is recorded.
 *
 * Run: ALLOW_PROD_DB_FROM_DEV=1 npx tsx script/test-webhook-replay.ts
 */
import { pool } from "../server/db";
import { randomBytes } from "crypto";

async function main() {
  const { recordWebhookEventOnce } = await import("../server/utils/webhook-dedup");

  const provider = "test_replay";
  const fingerprint = randomBytes(16).toString("hex");

  await pool.query(
    `DELETE FROM webhook_events WHERE provider=$1 AND provider_event_id=$2`,
    [provider, fingerprint],
  );

  let firstWasNew = false;
  let dupesDetected = 0;

  for (let i = 0; i < 5; i++) {
    const r = await recordWebhookEventOnce({
      provider,
      providerEventId: fingerprint,
      eventType: "test",
      rawPayload: { i },
    });
    if (i === 0) firstWasNew = r.isNew;
    else if (!r.isNew) dupesDetected++;
  }

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS n FROM webhook_events WHERE provider=$1 AND provider_event_id=$2`,
    [provider, fingerprint],
  );
  const n = countRes.rows[0].n;

  let pass = true;
  if (!firstWasNew) { console.log("✗ FAIL: first call did not return isNew=true"); pass = false; }
  if (dupesDetected !== 4) { console.log(`✗ FAIL: ${dupesDetected}/4 duplicates detected`); pass = false; }
  if (n !== 1) { console.log(`✗ FAIL: ${n} rows in webhook_events (expected 1)`); pass = false; }

  if (pass) {
    console.log("✓ Webhook idempotency holds: 5 replays → 1 row recorded, 4 dedupes detected");
  }

  await pool.query(
    `DELETE FROM webhook_events WHERE provider=$1 AND provider_event_id=$2`,
    [provider, fingerprint],
  );

  process.exit(pass ? 0 : 1);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
