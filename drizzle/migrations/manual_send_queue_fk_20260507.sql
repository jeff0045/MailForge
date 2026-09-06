-- DEFERRED MIGRATION (do NOT apply during peak send hours).
--
-- Goal: convert send_queue.contact_id from bigint → integer and add a
-- real FK to contacts(id) ON DELETE CASCADE, closing the orphan-leak
-- race that the application-layer hardening in storage.ts:deleteContact
-- and storage.ts:createQueueItem can only mitigate, not eliminate.
--
-- Why this is deferred:
--   1. ALTER COLUMN TYPE on a 6.4 GB hot table rewrites every row and
--      holds an ACCESS EXCLUSIVE lock — blocks all dispatcher reads and
--      writes for the duration. Estimated ~3-10 minutes on the current
--      data volume but could be longer under load.
--   2. The app-layer fix already protects all known code paths.
--   3. Schedule during a planned maintenance window (low send hours,
--      e.g. 04:00 UTC Sunday) and pause auto-sender first.
--
-- Pre-check (verified 2026-05-07, redo before applying):
--   max(send_queue.contact_id) = 279,468  (well under int32 max 2.1B)
--   max(contacts.id)           = 281,429  (well under int32 max 2.1B)
--   nulls/negatives/over-limit = 0
--
-- Apply with:
--   pm2 stop mailforge   # OR set auto-sender to paused
--   psql "$OVH_DATABASE_URL" -f drizzle/migrations/manual_send_queue_fk_20260507.sql
--   pm2 start mailforge
--
-- Then update shared/schema.ts:
--   contactId: integer("contact_id").references(() => contacts.id, { onDelete: "cascade" })

BEGIN;
-- Defensive: re-run orphan cleanup so the FK can be added without violating.
DELETE FROM send_queue s
WHERE s.contact_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = s.contact_id);

-- Type conversion. Postgres has no fast path for bigint→integer
-- (storage size differs), so this rewrites the table. The USING clause
-- is required even though no actual conversion is needed at the value
-- level.
ALTER TABLE send_queue
  ALTER COLUMN contact_id TYPE integer USING contact_id::integer;

-- Real FK with CASCADE. After this, contact deletion will atomically
-- clean up all queue rows for that contact at the DB layer — no
-- application-layer cleanup needed (the storage.ts:deleteContact
-- fast-path can be reverted, though leaving it harmless).
ALTER TABLE send_queue
  ADD CONSTRAINT send_queue_contact_id_fkey
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE;

COMMIT;
