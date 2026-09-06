-- T-9.7 #1 (2026-05-07): UNIQUE on bounce_tracking.email so incrementSoftBounce
-- can use INSERT ... ON CONFLICT (email) DO UPDATE — eliminates the
-- read-modify-write race where two webhooks for the same email arrive
-- concurrently and either lose an increment or trigger duplicate-key errors.
--
-- The existing non-unique btree index `bounce_tracking_email_idx` is implicitly
-- replaced by this unique index (both serve the lookup path); we drop it
-- AFTER creating the unique to avoid a query-plan gap.
--
-- Idempotent: CREATE INDEX CONCURRENTLY IF NOT EXISTS is supported on PG 9.5+.
-- CONCURRENTLY cannot run inside a transaction/DO block, so each statement is
-- top-level. Pre-dedupe step is gated by a regular DO block (allowed because it
-- doesn't use CONCURRENTLY).

-- 1. Defensive: resolve any pre-existing duplicates first (should be zero in prod).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND tablename='bounce_tracking' AND indexname='bounce_tracking_email_unique'
  ) THEN
    DELETE FROM bounce_tracking a
     USING bounce_tracking b
     WHERE a.email = b.email
       AND a.id    < b.id;
  END IF;
END$$;

-- 2. Create the unique index (CONCURRENTLY, idempotent).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS bounce_tracking_email_unique
  ON bounce_tracking (email);

-- 3. Drop the redundant non-unique index (the unique covers the lookup path).
DROP INDEX CONCURRENTLY IF EXISTS bounce_tracking_email_idx;
