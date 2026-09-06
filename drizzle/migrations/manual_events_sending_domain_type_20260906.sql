-- Supports getDomainHealthScores' grouped event counts without repeatedly
-- reading the wide events heap. Run manually because CONCURRENTLY cannot run
-- inside the transaction used by drizzle-kit push/migrate.
SET statement_timeout = 0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_sending_domain_type
  ON events (sending_domain_id, event_type);
RESET statement_timeout;