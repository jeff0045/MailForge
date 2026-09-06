-- T-9.5 #2: durable webhook event queue (event_inbox)
-- Idempotent — safe to re-run. Apply via:
--   ALLOW_PROD_DB_FROM_DEV=1 psql "$OVH_DATABASE_URL" -f drizzle/migrations/manual_event_inbox_20260507.sql

CREATE TABLE IF NOT EXISTS event_inbox (
  id                SERIAL PRIMARY KEY,
  event_type        VARCHAR(50) NOT NULL,
  provider          VARCHAR(50),
  node_id           INTEGER,
  sending_domain_id INTEGER,
  contact_id        INTEGER,
  campaign_id       INTEGER,
  send_queue_id     INTEGER,
  meta              JSONB DEFAULT '{}'::jsonb,
  received_at       TIMESTAMP NOT NULL DEFAULT NOW(),
  processed_at      TIMESTAMP,
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  status            VARCHAR(20) NOT NULL DEFAULT 'pending'
);

-- Hot index: processor's claim query
-- WHERE status='pending' AND received_at <= NOW() ORDER BY received_at LIMIT 500 FOR UPDATE SKIP LOCKED
CREATE INDEX IF NOT EXISTS idx_event_inbox_pending_due
  ON event_inbox (received_at) WHERE status = 'pending';

-- Cleanup index: prune processed rows older than 7 days
CREATE INDEX IF NOT EXISTS idx_event_inbox_processed_at
  ON event_inbox (processed_at) WHERE processed_at IS NOT NULL;

-- Status check
ALTER TABLE event_inbox DROP CONSTRAINT IF EXISTS chk_event_inbox_status;
ALTER TABLE event_inbox
  ADD CONSTRAINT chk_event_inbox_status
  CHECK (status IN ('pending', 'processed', 'dead'));
