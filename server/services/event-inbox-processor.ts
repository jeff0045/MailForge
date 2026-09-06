import type { Pool } from "pg";
import { recordHeartbeat, registerExpectedWorker } from "../utils/heartbeat";

/**
 * T-9.5 #2: event-inbox processor.
 *
 * Background worker that drains event_inbox → events. Uses
 * FOR UPDATE SKIP LOCKED so multiple instances (or future scale-out)
 * don't double-process. Failed rows retry with exponential backoff via
 * received_at advance; after MAX_ATTEMPTS they are marked status='dead'
 * for manual review.
 *
 * Throughput target: 500 rows/batch every 2s = 15k events/min sustained,
 * far above current peak of ~100 events/min.
 *
 * Feature-flagged via EVENT_INBOX_ENABLED (default true). When disabled,
 * the worker still drains existing rows so the inbox doesn't grow
 * indefinitely if writeEventInbox() is being called somewhere.
 */

const POLL_INTERVAL_MS = 2000;
const BATCH_SIZE = 500;
const MAX_ATTEMPTS = 8;
const DEAD_RETENTION_DAYS = 30;
const PROCESSED_RETENTION_DAYS = 7;

let pool: Pool | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;
let isProcessing = false;
let stopRequested = false;

const stats = {
  pollsRun: 0,
  rowsProcessed: 0,
  rowsFailed: 0,
  rowsDead: 0,
  lastBatchSize: 0,
  lastError: "" as string,
  lastErrorAt: 0,
};

export function startEventInboxProcessor(p: Pool): void {
  if (pollTimer) return;
  pool = p;
  stopRequested = false;
  // T-9.7 round 2: register so /api/health treats unbeating as stale.
  registerExpectedWorker("event_inbox_processor");
  pollTimer = setInterval(() => {
    if (stopRequested) return;
    void runOnce();
  }, POLL_INTERVAL_MS);
  cleanupTimer = setInterval(() => {
    if (stopRequested) return;
    void cleanup();
  }, 60 * 60 * 1000); // hourly cleanup
  console.log(`[event-inbox-processor] started (poll=${POLL_INTERVAL_MS}ms batch=${BATCH_SIZE} max_attempts=${MAX_ATTEMPTS})`);
  // Run once immediately on boot to drain any leftover rows from a prior crash
  setTimeout(() => { if (!stopRequested) void runOnce(); }, 3000);
}

export async function stopEventInboxProcessor(): Promise<void> {
  stopRequested = true;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
  // Wait briefly for any in-flight runOnce to finish
  const deadline = Date.now() + 5000;
  while (isProcessing && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
  }
}

async function runOnce(): Promise<void> {
  if (!pool || isProcessing) return;
  isProcessing = true;
  // T-9.7 round 2: heartbeat moved from entry to end-of-success.
  // Architect flagged on-entry beats as hiding fast error loops.
  let tickSucceeded = false;
  try {
    await processBatch();
    tickSucceeded = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stats.lastError = msg;
    stats.lastErrorAt = Date.now();
    console.warn(`[event-inbox-processor] poll error: ${msg}`);
  } finally {
    isProcessing = false;
    stats.pollsRun++;
    if (tickSucceeded) recordHeartbeat("event_inbox_processor");
  }
}

async function processBatch(): Promise<void> {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Claim a batch of pending rows. SKIP LOCKED ensures concurrent
    // processors never see the same row.
    const claimRes = await client.query(
      `SELECT id, event_type, provider, node_id, sending_domain_id,
              contact_id, campaign_id, send_queue_id, meta, attempt_count
       FROM event_inbox
       WHERE status = 'pending' AND received_at <= NOW()
       ORDER BY received_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [BATCH_SIZE],
    );
    const rows = claimRes.rows as Array<{
      id: number;
      event_type: string;
      provider: string | null;
      node_id: number | null;
      sending_domain_id: number | null;
      contact_id: number | null;
      campaign_id: number | null;
      send_queue_id: number | null;
      meta: Record<string, unknown> | null;
      attempt_count: number;
    }>;

    stats.lastBatchSize = rows.length;
    if (rows.length === 0) {
      await client.query("COMMIT");
      return;
    }

    const insertedIds: number[] = [];
    const failed: Array<{ id: number; attempt: number; err: string }> = [];

    for (const r of rows) {
      try {
        await client.query(
          `INSERT INTO events
            (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8::jsonb)`,
          [
            r.event_type,
            r.provider,
            r.node_id,
            r.sending_domain_id,
            r.contact_id,
            r.campaign_id,
            r.send_queue_id,
            JSON.stringify(r.meta ?? {}),
          ],
        );
        insertedIds.push(r.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({ id: r.id, attempt: r.attempt_count + 1, err: msg });
      }
    }

    // Mark successful rows
    if (insertedIds.length > 0) {
      await client.query(
        `UPDATE event_inbox SET status='processed', processed_at=NOW()
         WHERE id = ANY($1::int[])`,
        [insertedIds],
      );
      stats.rowsProcessed += insertedIds.length;
    }

    // Update failed rows
    for (const f of failed) {
      if (f.attempt >= MAX_ATTEMPTS) {
        await client.query(
          `UPDATE event_inbox
             SET status='dead', attempt_count=$1, last_error=$2
           WHERE id=$3`,
          [f.attempt, f.err.slice(0, 1000), f.id],
        );
        stats.rowsDead++;
      } else {
        // Exponential backoff: schedule next attempt by advancing received_at.
        // Use typed make_interval (vs string concat ::interval) so a bad value
        // throws BEFORE rather than mid-transaction (architect review finding).
        const backoffSec = Math.min(900, Math.max(1, Math.floor(5 * Math.pow(2, f.attempt - 1))));
        await client.query(
          `UPDATE event_inbox
             SET attempt_count=$1, last_error=$2,
                 received_at = NOW() + make_interval(secs => $3::int)
           WHERE id=$4`,
          [f.attempt, f.err.slice(0, 1000), backoffSec, f.id],
        );
        stats.rowsFailed++;
      }
    }

    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

async function cleanup(): Promise<void> {
  if (!pool) return;
  try {
    const procRes = await pool.query(
      `DELETE FROM event_inbox
       WHERE status='processed' AND processed_at < NOW() - ($1 || ' days')::interval`,
      [PROCESSED_RETENTION_DAYS],
    );
    if (procRes.rowCount && procRes.rowCount > 0) {
      console.log(`[event-inbox-processor] cleanup: pruned ${procRes.rowCount} processed rows`);
    }
    // Don't delete dead rows automatically — they need manual review.
    // Just emit a warning if dead-row count is climbing.
    const deadRes = await pool.query(
      `SELECT COUNT(*)::int AS n FROM event_inbox
       WHERE status='dead' AND received_at < NOW() - ($1 || ' days')::interval`,
      [DEAD_RETENTION_DAYS],
    );
    const deadCount = deadRes.rows[0]?.n ?? 0;
    if (deadCount > 0) {
      console.warn(`[event-inbox-processor] WARN: ${deadCount} dead rows older than ${DEAD_RETENTION_DAYS}d need manual review`);
    }
  } catch (err) {
    console.warn(`[event-inbox-processor] cleanup error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function getEventInboxProcessorStats() {
  return { ...stats, isProcessing, stopRequested };
}
