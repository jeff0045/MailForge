-- Audit fix #2 architect-review follow-up (2026-05-13).
--
-- Partial indexes that back the new queue-health probe in
-- server/utils/queue-stats.ts. Without these, each /api/health hit
-- (every 60s from the watchdog, plus operator polls) would scan the
-- 6.4 GB send_queue table.
--
-- Idempotent (CREATE INDEX IF NOT EXISTS). CONCURRENT so we don't
-- ACCESS EXCLUSIVE lock send_queue at deploy time. CONCURRENTLY cannot
-- run inside a transaction block — psql at the top level is fine.

-- 1. (status='queued', scheduled_send_time ASC) — backs the
--    "oldest queued message" probe (ORDER BY scheduled_send_time LIMIT 1).
CREATE INDEX CONCURRENTLY IF NOT EXISTS
  idx_send_queue_queued_scheduled_partial
  ON send_queue (scheduled_send_time)
  WHERE status = 'queued';

-- 2. (status, COALESCE(sent_at, scheduled_send_time)) — backs the
--    "failed in last hour" probe. The COALESCE makes a true expression
--    index impractical, but the small queued+processing+failed live
--    index keeps the fallback scan fast.
CREATE INDEX CONCURRENTLY IF NOT EXISTS
  idx_send_queue_failed_recent_partial
  ON send_queue (sent_at, scheduled_send_time)
  WHERE status = 'failed';
