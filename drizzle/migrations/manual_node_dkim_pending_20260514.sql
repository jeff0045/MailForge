-- T-OVH-52 (2026-05-14): per-node DKIM rotation support.
--
-- Adds three optional columns to `nodes` so an operator can stage a new
-- DKIM keypair without touching the active key. Rotation flow:
--   1. script/rotate-dkim-key.ts <nodeId> generates an RSA-2048 keypair,
--      writes _pending columns + dkim_rotation_started_at = NOW(), and
--      publishes the new public key as a TXT record via Cloudflare for
--      every sending_domain that sends through that node.
--   2. assembleEmailData() in smtp.ts dual-signs every outbound mail
--      with BOTH the active key and the pending key while pending is
--      populated, so neither selector can break delivery during DNS
--      propagation.
--   3. After ≥4h (DNS TTL grace), script/promote-dkim-key.ts <nodeId>
--      resolves the pending selector publicly to confirm propagation,
--      then atomically swaps pending → active and clears pending.
--
-- All three columns are nullable; an idle node simply has _pending NULL
-- and dual-signing is skipped. IF NOT EXISTS keeps this migration safe
-- to re-run.

ALTER TABLE nodes
  ADD COLUMN IF NOT EXISTS dkim_selector_pending varchar(100),
  ADD COLUMN IF NOT EXISTS dkim_private_key_pending text,
  ADD COLUMN IF NOT EXISTS dkim_rotation_started_at timestamp;

-- No backfill needed — NULL means "no rotation in progress", which is
-- the correct state for every existing node.
