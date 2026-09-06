-- B-PROMO 2026-05-22: promotion_sends table for the per-recipient "sent feed".
-- 30-day retention enforced by server/services/promotion-sends-sweeper.ts.
-- All campaign types recorded (transactional + promotional) per user choice.
--
-- Storage forecast at current fleet (~30k sends/day, ~25KB avg HTML):
--   30d  ≈  22 GB
--   90d  ≈  67 GB
-- Indexes are intentionally minimal — filter on sent_at + 3 FK lookups
-- covers every documented query in the new /api/promotions endpoint.
-- Adding more later is cheap; trimming bloat under load is not.
--
-- Rollback: DROP TABLE promotion_sends CASCADE;

BEGIN;

CREATE TABLE IF NOT EXISTS promotion_sends (
  id SERIAL PRIMARY KEY,
  send_queue_id INTEGER,
  campaign_id INTEGER,
  template_id INTEGER,
  brand_id INTEGER,
  node_id INTEGER,
  contact_id INTEGER,
  recipient_email VARCHAR(320) NOT NULL,
  from_email VARCHAR(320),
  subject TEXT,
  html_body TEXT,
  text_body TEXT,
  provider VARCHAR(50),
  provider_message_id VARCHAR(255),
  sent_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_promotion_sends_sent_at ON promotion_sends (sent_at);
CREATE INDEX IF NOT EXISTS idx_promotion_sends_campaign_id ON promotion_sends (campaign_id);
CREATE INDEX IF NOT EXISTS idx_promotion_sends_brand_id ON promotion_sends (brand_id);
CREATE INDEX IF NOT EXISTS idx_promotion_sends_recipient ON promotion_sends (recipient_email);

COMMIT;
