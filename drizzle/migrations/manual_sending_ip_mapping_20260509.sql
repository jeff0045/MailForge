-- T-21 (2026-05-09): Move sending_domain → outbound IP mapping into the DB.
--
-- Background: the per-domain dedicated-IP wiring used to live in two
-- places — script/deploy-t6-dedicated-ips.ts (Cloudflare A records) and
-- script/deploy-ovh-sender-transport.sh (sender_transport map + master.cf
-- transport block + smtpd listener). Every new domain (T-2, T-6, T-11)
-- needed parallel edits in both files plus the replit.md HELO table —
-- easy to drift, easy to forget one. A drift here directly tanks
-- deliverability (HELO/SPF/PTR misalignment).
--
-- This migration adds 4 columns to sending_domains and seeds them with
-- the current production wiring as a one-time backfill. After this:
--   - script/deploy-t6-dedicated-ips.ts reads assignments from the DB
--   - script/deploy-ovh-sender-transport.sh reads them via
--     script/gen-postfix-sender-config.ts
--   - script/check-ip-helo-alignment.ts diffs DB vs live infra
--
-- Adding a new dedicated-IP domain is now a single UPDATE + re-run of
-- both deploy scripts. The CANADA777_ONLINE_IP env-var override is no
-- longer needed (set the column instead) but is still honored as a
-- fallback for the migration window.
--
-- Idempotent: ALTER uses IF NOT EXISTS, UPDATEs are guarded by IS NULL
-- so re-running this never clobbers operator-set values.
--
-- The schema column types intentionally allow NULL because most rows
-- (VPS2-hosted domains, default-IP domains) don't have dedicated wiring,
-- and canada777.online has reserved transport/port/helo but no IP yet.

ALTER TABLE sending_domains
  ADD COLUMN IF NOT EXISTS outbound_ip       varchar(45),
  ADD COLUMN IF NOT EXISTS postfix_transport varchar(32),
  ADD COLUMN IF NOT EXISTS listener_port     integer,
  ADD COLUMN IF NOT EXISTS helo_hostname     varchar(255);

-- T-2 / pre-T-6 transports (already deployed and serving traffic).
UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.161.42.204'),
  postfix_transport = COALESCE(postfix_transport, 'smtp204'),
  listener_port     = COALESCE(listener_port,     10204),
  helo_hostname     = COALESCE(helo_hostname,     'mail.american777.com')
WHERE domain = 'american777.com';

UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.161.42.205'),
  postfix_transport = COALESCE(postfix_transport, 'smtp205'),
  listener_port     = COALESCE(listener_port,     10205),
  helo_hostname     = COALESCE(helo_hostname,     'mail.newfoundland777.com')
WHERE domain = 'newfoundland777.com';

UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.161.42.207'),
  postfix_transport = COALESCE(postfix_transport, 'smtp207'),
  listener_port     = COALESCE(listener_port,     10207),
  helo_hostname     = COALESCE(helo_hostname,     'mail.canada777.today')
WHERE domain = 'canada777.today';

UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.79.35.182'),
  postfix_transport = COALESCE(postfix_transport, 'smtp182'),
  listener_port     = COALESCE(listener_port,     10182),
  helo_hostname     = COALESCE(helo_hostname,     'mail.canada777.store')
WHERE domain = 'canada777.store';

-- T-6 transports (deployed 2026-05-09).
UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.161.42.210'),
  postfix_transport = COALESCE(postfix_transport, 'smtp210'),
  listener_port     = COALESCE(listener_port,     10210),
  helo_hostname     = COALESCE(helo_hostname,     'mail.michigan777.com')
WHERE domain = 'michigan777.com';

UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.79.35.183'),
  postfix_transport = COALESCE(postfix_transport, 'smtp183'),
  listener_port     = COALESCE(listener_port,     10183),
  helo_hostname     = COALESCE(helo_hostname,     'mail.novascotia777.com')
WHERE domain = 'novascotia777.com';

UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.79.35.184'),
  postfix_transport = COALESCE(postfix_transport, 'smtp184'),
  listener_port     = COALESCE(listener_port,     10184),
  helo_hostname     = COALESCE(helo_hostname,     'mail.novascotia777.ca')
WHERE domain = 'novascotia777.ca';

-- Note: transport name is "smtp018" (zero-padded), listener is 10018.
-- Mismatch is intentional — the transport name was chosen to read
-- naturally next to the others in master.cf, the port follows the
-- 102XX/100YY pattern of the other nodes.
UPDATE sending_domains SET
  outbound_ip       = COALESCE(outbound_ip,       '51.79.45.18'),
  postfix_transport = COALESCE(postfix_transport, 'smtp018'),
  listener_port     = COALESCE(listener_port,     10018),
  helo_hostname     = COALESCE(helo_hostname,     'mail.newfoundland777.ca')
WHERE domain = 'newfoundland777.ca';

-- T-11: canada777.online has reserved transport/port/helo but no IP yet
-- (waiting on a new OVH failover IP order). The deploy scripts treat
-- outbound_ip IS NULL as "deferred — skip this row".
UPDATE sending_domains SET
  postfix_transport = COALESCE(postfix_transport, 'smtp211'),
  listener_port     = COALESCE(listener_port,     10211),
  helo_hostname     = COALESCE(helo_hostname,     'mail.canada777.online')
WHERE domain = 'canada777.online';

-- Sanity check: print the current dedicated-IP rollout state. Useful as
-- a one-shot operator overview after running the migration.
DO $$
DECLARE r record;
BEGIN
  RAISE NOTICE 'sending_domains dedicated-IP rollout (T-21):';
  FOR r IN
    SELECT domain, outbound_ip, postfix_transport, listener_port, helo_hostname
    FROM sending_domains
    WHERE postfix_transport IS NOT NULL
    ORDER BY postfix_transport
  LOOP
    RAISE NOTICE '  %  ip=%  transport=%  port=%  helo=%',
      rpad(r.domain, 24), coalesce(r.outbound_ip, '<deferred>'),
      r.postfix_transport, r.listener_port, r.helo_hostname;
  END LOOP;
END $$;
