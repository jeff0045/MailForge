-- G10 (Per-IP-per-ISP cold ramp) — 2026-05-08
-- Adds first_send_at column to isp_throttle_state so the throttle manager
-- can track when a (nodeId, isp) pair first sent, and apply a doubling
-- per-day cap (default 50/day → 2x/day until config.dailyLimit) for the
-- first 7 days of any new pair.
--
-- Idempotent: safe to run multiple times.
-- Backward-compat: existing rows get first_send_at=0 (sentinel for
-- "legacy warm pair" — code skips the ramp when firstSendAt=0 AND
-- lastSendAt>0). New pairs created after deploy: recordSend sets
-- firstSendAt=NOW on the very first send.

ALTER TABLE isp_throttle_state
  ADD COLUMN IF NOT EXISTS first_send_at BIGINT NOT NULL DEFAULT 0;

-- No index needed — column is read alongside the row, never queried alone.
