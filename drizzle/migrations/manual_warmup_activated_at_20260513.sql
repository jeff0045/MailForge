-- Audit fix #1 (2026-05-13): post-warmup cap auto-promotion column.
--
-- Adds sending_domains.warmup_activated_at, used by
-- warmup-scheduler.promoteActiveDomainCaps() to ramp hard_daily_limit
-- 2x/day for 14 days after a domain leaves "warming" status.
--
-- Idempotent. Safe to re-run. ACCESS EXCLUSIVE on sending_domains for
-- ~50ms (small table, ~15 rows).

BEGIN;

ALTER TABLE sending_domains
  ADD COLUMN IF NOT EXISTS warmup_activated_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS last_cap_promotion_at TIMESTAMP;

-- Backfill: any domain currently in active/ready that doesn't have an
-- activation timestamp gets one set to NOW(). This is the gentlest start
-- — the daily promoter will see a 0-day age and bump from current cap on
-- the next tick. (If we backfilled to warmup_started_at + 60d, domains
-- that activated months ago would jump straight to 7500 which is too
-- aggressive without recent reputation signal.)
UPDATE sending_domains
   SET warmup_activated_at = NOW()
 WHERE warmup_activated_at IS NULL
   AND warmup_status IN ('active', 'ready');

COMMIT;
