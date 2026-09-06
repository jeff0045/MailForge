-- 2026-05-16: defence-in-depth idempotency for events mirror.
--
-- Background: server/utils/event-mirror.ts mirrors provider webhook
-- bounce/complaint signals into the events table. The single-statement
-- INSERT … WHERE NOT EXISTS is atomic in Postgres, but in the (rare)
-- concurrent-replay scenario where both writers acquire the same
-- snapshot before either commits, both NOT EXISTS predicates can
-- evaluate to true and both rows can land — inflating bounced /
-- complained counts.
--
-- This partial unique index closes the race by failing one of the
-- inserts with SQLSTATE 23505, which mirrorBounceOrComplaint catches
-- and treats as a successful dedupe.
--
-- Partial (WHERE send_queue_id IS NOT NULL AND event_type IN (...))
-- to keep the index narrow: only the two event types we mirror, and
-- only rows that have a send_queue_id (other event paths — opened,
-- clicked, delivered, etc. — write multiple rows per send_queue_id
-- and MUST NOT be deduped here).
--
-- Safe to re-run (CREATE INDEX IF NOT EXISTS); safe on prod because
-- bounce/complaint events are currently empty (pre-mirror deploy) or
-- already unique by webhook-dedup table for new traffic.
CREATE UNIQUE INDEX IF NOT EXISTS events_send_queue_unique_event_type
  ON events (send_queue_id, event_type)
  WHERE send_queue_id IS NOT NULL
    AND event_type IN ('bounced', 'complained');
