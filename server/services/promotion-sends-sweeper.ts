/**
 * B-PROMO 2026-05-22: 30-day retention sweeper for promotion_sends.
 *
 * Runs once an hour, deletes rows where sent_at < NOW() - retention.
 * Retention is env-configurable (`PROMOTION_FEED_RETENTION_DAYS`,
 * default 30) so ops can shrink the window without a code push when
 * disk pressure shows up.
 *
 * Idempotent — DELETE … WHERE sent_at < cutoff is safe to run on every
 * tick even if it just ran. Bounded by LIMIT (cleaning happens in
 * chunks to avoid a single 22-GB DELETE locking the table).
 */
import { pool } from "../db";

const RETENTION_DAYS = Number(process.env.PROMOTION_FEED_RETENTION_DAYS) || 30;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1h
const BATCH_LIMIT = Number(process.env.PROMOTION_FEED_SWEEP_BATCH) || 10000;

let handle: NodeJS.Timeout | null = null;
let sweeping = false;

export async function sweepOnce(): Promise<{ deleted: number; batches: number }> {
  if (sweeping) return { deleted: 0, batches: 0 };
  sweeping = true;
  let deleted = 0;
  let batches = 0;
  try {
    // Chunked delete keeps each statement small + index-driven.
    // CTE form needed because plain DELETE … LIMIT isn't standard SQL
    // and Postgres requires the WHERE id IN (…) wrapper.
    for (let i = 0; i < 100; i++) {
      // Deterministic oldest-first ordering: keeps each batch on the
      // sent_at index (cheap range scan), behaves predictably under
      // concurrent writes, and lets vacuum reclaim contiguous pages.
      const res = await pool.query(
        `DELETE FROM promotion_sends
          WHERE id IN (
            SELECT id FROM promotion_sends
             WHERE sent_at < NOW() - ($1 || ' days')::interval
             ORDER BY sent_at, id
             LIMIT $2
          )`,
        [RETENTION_DAYS, BATCH_LIMIT],
      );
      const n = res.rowCount ?? 0;
      deleted += n;
      batches++;
      if (n < BATCH_LIMIT) break;
    }
  } catch (err) {
    console.warn("[promotion-sweeper] sweep failed:", err instanceof Error ? err.message : String(err));
  } finally {
    sweeping = false;
  }
  return { deleted, batches };
}

export function startPromotionSendsSweeper(): void {
  if (handle) return;
  // Initial run on boot — 60s in so we don't race startup migrations.
  setTimeout(() => { void sweepOnce(); }, 60_000);
  handle = setInterval(() => { void sweepOnce(); }, SWEEP_INTERVAL_MS);
}

export function stopPromotionSendsSweeper(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
