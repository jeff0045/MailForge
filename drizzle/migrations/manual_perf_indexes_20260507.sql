-- Manual performance migration 2026-05-07.
-- Closes 39 unindexed FK columns identified in the database integrity sweep,
-- drops one duplicate index on events, and cleans 1,147 orphan send_queue
-- rows whose contacts were GDPR-purged after April 2026.
--
-- All CREATE INDEX statements use CONCURRENTLY so production sends are not
-- blocked. CONCURRENTLY cannot run inside a transaction — execute these
-- one at a time. IF NOT EXISTS makes the script idempotent.
--
-- Apply on OVH with:
--   psql "$OVH_DATABASE_URL" -f drizzle/migrations/manual_perf_indexes_20260507.sql

-- === Tier 1: Tiny tables (instant build, but eliminates seq-scan hot paths) ===
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_campaigns_template_id ON campaigns(template_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_campaigns_segment_id  ON campaigns(segment_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_campaigns_list_id     ON campaigns(list_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_campaigns_domain_id   ON campaigns(domain_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_segments_brand_id     ON segments(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_templates_brand_id    ON templates(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sending_domains_node_id ON sending_domains(node_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_keys_user_id      ON api_keys(user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_user_id     ON audit_log(user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contact_imports_brand_id ON contact_imports(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contact_brand_subscriptions_brand_id ON contact_brand_subscriptions(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ip_actions_node_id    ON ip_actions(node_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ip_pools_node_id      ON ip_pools(node_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pool_ips_node_id      ON pool_ips(node_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_promotions_brand_id   ON promotions(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bonuses_contact_id    ON bonuses(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bonuses_promotion_id  ON bonuses(promotion_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cashbacks_contact_id  ON cashbacks(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dmarc_reports_mailbox_id ON dmarc_reports(mailbox_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dmarc_source_stats_report_id ON dmarc_source_stats(report_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vip_retention_alerts_contact_id ON vip_retention_alerts(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vip_retention_alerts_brand_id   ON vip_retention_alerts(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contact_lifecycle_events_brand_id   ON contact_lifecycle_events(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contact_lifecycle_events_contact_id ON contact_lifecycle_events(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_escalation_lifecycles_brand_id   ON escalation_lifecycles(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_escalation_lifecycles_contact_id ON escalation_lifecycles(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_escalation_emails_brand_id     ON escalation_emails(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_escalation_emails_contact_id   ON escalation_emails(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_escalation_emails_lifecycle_id ON escalation_emails(lifecycle_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ftd_golden_hour_brand_id   ON ftd_golden_hour_sequences(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ftd_golden_hour_contact_id ON ftd_golden_hour_sequences(contact_id);

-- === Tier 2: Medium tables (~20MB-345MB, builds in seconds) ===
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_segment_contacts_contact_id ON segment_contacts(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_list_contacts_contact_id    ON list_contacts(contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ip_reputation_scores_node_id ON ip_reputation_scores(node_id);

-- === Tier 3: Large tables (1GB+, builds may take minutes) ===
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_node_id          ON events(node_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_sending_domain_id ON events(sending_domain_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contacts_brand_id        ON contacts(brand_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_send_queue_node_id            ON send_queue(node_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_send_queue_sending_domain_id  ON send_queue(sending_domain_id);

-- === Drop confirmed duplicate (saves 204 MB, eliminates write-amp on every event) ===
-- idx_events_campaign_type_ts_v2 = (campaign_id, event_type, timestamp DESC)
-- idx_ev_campaign_type_ts        = (campaign_id, event_type, timestamp)
-- Postgres scans btree forward or backward equally, so v2 strictly dominates.
DROP INDEX CONCURRENTLY IF EXISTS idx_ev_campaign_type_ts;

-- === Orphan cleanup (1,147 rows, all in terminal status — safe DELETE) ===
-- These survived a GDPR contact purge in April 2026 because send_queue had
-- no FK CASCADE to contacts. Future GDPR purges should also DELETE these.
DELETE FROM send_queue s
WHERE NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = s.contact_id)
  AND s.status IN ('cancelled', 'failed', 'delivered', 'sent', 'expired', 'bounced');
