-- T003 / P2 (2026-05-19): failure-class taxonomy for send_queue.
--
-- Adds a nullable `failure_class` column + supporting index + heuristic
-- backfill of historical status='failed' rows. Non-breaking: status='failed'
-- stays for back-compat with every existing query/dashboard; this column
-- adds the orthogonal "WHY it failed" dimension that the SLO needs.
--
-- The runtime classifier (server/utils/failure-class.ts `classifyFailure`)
-- uses the SAME error-string patterns this backfill UPDATE uses. Future
-- maintainers MUST keep both in sync — see the doc-comment at the top of
-- failure-class.ts.
--
-- Apply order is safe:
--   1) ADD COLUMN is metadata-only (no rewrite) for nullable text in PG.
--   2) Index is partial (only WHERE failure_class IS NOT NULL) so it stays
--      tiny while >99% of send_queue rows have status<>'failed'.
--   3) Backfill UPDATE walks only `status='failed' AND failure_class IS NULL`,
--      classified in-statement with no app round-trip. Idempotent.
--
-- Rollback: `ALTER TABLE send_queue DROP COLUMN failure_class;`
-- (Drops the index automatically. Zero risk to existing reads.)

BEGIN;

ALTER TABLE send_queue
  ADD COLUMN IF NOT EXISTS failure_class text;

CREATE INDEX IF NOT EXISTS idx_send_queue_failure_class
  ON send_queue (failure_class)
  WHERE failure_class IS NOT NULL;

-- Backfill: every existing status='failed' row gets a class. Ordered most
-- specific first (capacity_expired → policy_blocked → suppressed → default
-- failed_transport) — matches `classifyFailure` precedence exactly.
UPDATE send_queue
   SET failure_class = CASE
     -- capacity_expired (P1 hard-cap)
     WHEN error ~* 'capacity_expired'
       THEN 'capacity_expired'

     -- policy_blocked: internal-policy / data-integrity stops
     WHEN error ~* 'missing brain payload|brain payload missing'
       THEN 'policy_blocked'
     WHEN error ~* 'campaign not found|contact not found'
       THEN 'policy_blocked'
     WHEN error ~* 'invalid payload'
       THEN 'policy_blocked'
     WHEN error ~* 'unrendered[_ ]template[_ ]token'
       THEN 'policy_blocked'
     WHEN error ~* 'content filtered'
       THEN 'policy_blocked'
     WHEN error ~* 'domain[_ ]not[_ ]found'
       THEN 'policy_blocked'
     WHEN error ~* 'promotion[ -]?shield|bonus[ -]?hunter|blocked bonus'
       THEN 'policy_blocked'

     -- suppressed: recipient-side terminal
     WHEN error ~* 'recipient (domain )?(is )?suppressed'
       THEN 'suppressed'
     WHEN error ~* 'globally_suppressed|brand_unsubscribed'
       THEN 'suppressed'
     WHEN error ~* 'email suppressed'
       THEN 'suppressed'
     WHEN error ~* 'domain suppressed'
       THEN 'suppressed'
     WHEN error ~* 'unsubscribed from brand'
       THEN 'suppressed'
     WHEN error ~* 'engagement[_ ]sunset'
       THEN 'suppressed'
     WHEN error ~* 'contact status: (unsubscribed|bounced|complained)'
       THEN 'suppressed'
     WHEN error ~* '^suppressed \('
       THEN 'suppressed'

     -- default: real transport failure
     ELSE 'failed_transport'
   END
 WHERE status = 'failed'
   AND failure_class IS NULL;

COMMIT;
