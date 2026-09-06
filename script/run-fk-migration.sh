#!/usr/bin/env bash
# T-9.5 #1: send_queue.contact_id FK migration runner.
#
# Performs the deferred migration from manual_send_queue_fk_20260507.sql
# with safety rails:
#   - lock_timeout=30s (abort if migration can't grab lock cleanly)
#   - statement_timeout=20min (allow the rewrite to finish)
#   - prints in-flight depth before + after
#   - runs orphan pre-check on its own (does NOT trust the migration's
#     defensive cleanup as the only guard)
#   - prints duration + verifies FK exists on success
#
# Recommended sequence (run from this workspace):
#   1. SSH to OVH, run `pm2 stop mailforge` (or use the graceful drain)
#   2. ALLOW_PROD_DB_FROM_DEV=true bash script/run-fk-migration.sh
#   3. SSH to OVH, run `pm2 start mailforge`
#
# Estimated duration: 3-10 min on the current 6.4 GB send_queue.
# During that window, all dispatcher queries will block (or fail with
# 60s statement_timeout). The graceful-drain shutdown ensures clean
# resumption when pm2 starts back up.

set -euo pipefail

if [[ -z "${OVH_DATABASE_URL:-}" ]]; then
  echo "ERROR: OVH_DATABASE_URL not set"; exit 1
fi
if [[ "${ALLOW_PROD_DB_FROM_DEV:-}" != "true" ]]; then
  echo "ERROR: set ALLOW_PROD_DB_FROM_DEV=true to authorize this destructive migration"; exit 1
fi

PSQL=(psql "$OVH_DATABASE_URL" -P pager=off -v ON_ERROR_STOP=1 -X)

echo "=== Pre-check: in-flight rows + orphans + max id ==="
"${PSQL[@]}" <<'EOF'
SELECT
  pg_size_pretty(pg_total_relation_size('send_queue')) AS sq_size,
  (SELECT COUNT(*) FROM send_queue WHERE status IN ('queued','processing')) AS in_flight,
  (SELECT COUNT(*) FROM send_queue WHERE created_at > NOW() - INTERVAL '5 min') AS last_5min,
  (SELECT COUNT(*) FROM send_queue sq
     WHERE sq.contact_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = sq.contact_id)) AS orphans,
  (SELECT MAX(contact_id) FROM send_queue WHERE contact_id IS NOT NULL) AS max_cid;

DO $$
DECLARE m bigint;
BEGIN
  SELECT MAX(contact_id) INTO m FROM send_queue WHERE contact_id IS NOT NULL;
  IF m > 2147483647 THEN
    RAISE EXCEPTION 'max contact_id % exceeds int32 range — abort', m;
  END IF;
END$$;
EOF

echo ""
read -r -p "Proceed with FK migration? Type 'yes' to continue: " confirm
if [[ "$confirm" != "yes" ]]; then
  echo "Aborted by operator."
  exit 0
fi

echo "=== Running migration (lock_timeout=30s, statement_timeout=20min) ==="
START_TS=$(date +%s)
"${PSQL[@]}" -c "SET lock_timeout = '30s'; SET statement_timeout = '20min';" \
             -f drizzle/migrations/manual_send_queue_fk_20260507.sql
DURATION=$(( $(date +%s) - START_TS ))
echo "Migration completed in ${DURATION}s"

echo ""
echo "=== Post-verify ==="
"${PSQL[@]}" -c "\d send_queue" | grep -E "contact_id|send_queue_contact_id_fkey|FOREIGN KEY" || true
"${PSQL[@]}" <<'EOF'
SELECT 'send_queue.contact_id type:' AS check, data_type
FROM information_schema.columns
WHERE table_name='send_queue' AND column_name='contact_id';

SELECT 'FK exists:' AS check, COUNT(*) AS n
FROM pg_constraint
WHERE conname='send_queue_contact_id_fkey';
EOF

echo ""
echo "=== DONE. Restart mailforge with: pm2 start mailforge ==="
echo "=== Then update shared/schema.ts: ==="
echo "    contactId: integer(\"contact_id\").references(() => contacts.id, { onDelete: \"cascade\" })"
