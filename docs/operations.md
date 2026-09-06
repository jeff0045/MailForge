# MailForge — Operations Reference

Stable reference material for the MailForge email platform. Split out of `replit.md` 2026-05-27 to keep the root runbook tight. The root `replit.md` is the live runbook (commands, env, user preferences); this file is everything that does not change between deploys.

Historical operational events live in `CHANGELOG.md`.

## Optional env feature flags
Defaults shown; full semantics in code.

| Flag | Default | Purpose / file |
| --- | --- | --- |
| `BRAIN_PAYLOAD_CONSISTENCY_MODE` | `log` (prod=`enforce`) | Block broken-promise sends at `/api/v1/deliver*` (`brain-payload-consistency`) |
| `UNSUBSCRIBE_ALLOW_TOKENLESS` | unset (tokens REQUIRED) | Emergency escape hatch for the tokenless-unsubscribe fix (audit 2026-07-11). Unset/false: an unsubscribe request without `?t=<token>` gets the anti-enumeration fake-success response and does NOT unsubscribe anyone (all generated links embed tokens, so tokenless = attacker or scanner). Set to literal `true` ONLY if a legacy tokenless link ever surfaces — and treat that as an incident: it re-opens the mass-unsubscribe-by-ID vector. Guard: `script/test-unsubscribe-token-required.ts` |
| `BRAIN_QUEUE_DAILY_CUTOFF_*` | off | Daily-matrix expiry sweeper. Rollout: `false → true (dry_run) → true (live)` (`queue-expiry-sweeper.ts`) |
| `OVH_TZ_PRIME_BOOST_*` | live | G9 TZ-aware OVH preference. Soft, never empties pool |
| `CALLBACK_HEALTH_FAIL_RATIO` / `_FAIL_MIN` | 0.5 / 20 | Outbound callback storm thresholds (`callback-stats.ts`). Both required to flip degraded |
| `WEBHOOK_HEALTH_FAIL_RATIO` / `_FAIL_MIN` | 0.5 / 20 | Inbound provider-webhook storm thresholds (`webhook-stats.ts`). Surfaces at `/api/v1/webhooks/health` |
| `QUEUE_HEALTH_DEPTH_WARN` / `_OLDEST_WARN_SECONDS` / `_FAILED_WARN` | 50000 / 1800 / 500 | `queueHealth.degraded` thresholds (`queue-stats.ts`). Body-flag only — never escalates to 503 |
| `EVENT_INBOX_DEPTH_WARN` / `EVENT_INBOX_OLDEST_WARN_SECONDS` / `EVENT_INBOX_DEAD_WARN` | 1000 / 600 / 10 | `eventInboxHealth.degraded` thresholds (`event-inbox-stats.ts`). Body-flag only — surfaces a wedged `event-inbox-processor` before queue depth alarms fire. Also surfaced under `eventInbox` on `/api/v1/callbacks/health` |
| `BRAIN_BACKPRESSURE_*` | off | Env-gated 429 middleware ahead of `idempotencyMiddleware` |
| `CONTACTS_IMPORT_HARD_CAP` | 10000 | HTTP 413 above this on `/api/contacts/import*` |
| `CAPACITY_DEFER_MODE` | `log` (prod target=`enforce`) | P1 capacity-exhaustion deferral. `off`=legacy 10-retry-then-fail; `log`=compute+log defer, run legacy; `enforce`=actually defer (bump `scheduled_send_time` with exp backoff 60s→30min, hard cap at `CAPACITY_DEFER_MAX_AGE_SECONDS`). Stops the "Throttled 10 times: No sending domain available" failure leak. `brain-queue-worker.handleCapacityDeferral` |
| `CAPACITY_DEFER_MAX_AGE_SECONDS` | 21600 (6h) | Queue-age hard cap for capacity-deferred rows. Older rows go terminal `failed` with `error="capacity_expired ..."` instead of deferring indefinitely |
| `PROMOTION_FEED_RETENTION_DAYS` | 30 | Retention for `promotion_sends` rows. Hourly sweeper (`promotion-sends-sweeper.ts`) deletes older rows in 10k-row batches. Shrink (not raise) under disk pressure |
| `PROMOTION_FEED_SWEEP_BATCH` | 10000 | Per-tick DELETE batch size for the sweeper. Lower if vacuum can't keep up |
| `HERO_IMAGE_HTTPS_BASE` | unset (inert) | Display-time hero-image fix (`utils/hero-image-rewrite.ts`). When set (e.g. `https://images.play-777-now.com`), the `/api/promotions/:id` handler rewrites legacy plain-`http://IP:5077` hero URLs baked into stored email HTML to this HTTPS origin so the admin Promotions Feed preview iframe (HTTPS) no longer mixed-content-blocks them. Pure origin swap — path preserved, so the HTTPS host must serve the identical `/hero-images/...` tree (nginx+TLS vhost). Inert/no-op while unset; only fixes the admin preview, NOT outbound mail (new sends are fixed by Brain emitting the HTTPS URL). |
| `HERO_IMAGE_INSECURE_ORIGIN` | `http://51.255.201.106:5077` | Override the insecure origin matched by `HERO_IMAGE_HTTPS_BASE` rewrite, if the legacy image box IP/port ever changes |
| `ENGAGEMENT_REFRESH_ACTIVE` | unset (OFF) | Recompute + persist `sending_domains.engagement_score` for `active`/`ready` domains once per daily warmup tick (`warmup-scheduler.runDailyAdvancement` → `refreshActiveDomainEngagement`, score column ONLY — never limits). Active domains otherwise never recompute, so they freeze at stale `0.00`/`100.00` and `routing-engine` (penalizes score<50, boosts >=90) drains healthy senders — this is what pinned pennsylvania/michigan/newjersey777 at 0.00 while they had ~10-15% real open rates. **Enabling shifts routing weights** (verified dry-run: the 5 active domains converge to ~62-72, none paused), so it is a deliberate opt-in per the zero-behavior-change flag convention. Paired with the always-on `calculateDomainMetrics` attribution fix (opens/clicks carry NULL `sending_domain_id`, so the metric now joins `send_queue` via COALESCE). Guarded by `engagement-score-attribution` regression test |
| `OVH_BREAKER_AUTO_RECOVERY` | unset (OFF) — **set `true` in prod since 2026-07-11** | Circuit-breaker auto-recovery sweep (`circuit-breaker.recoverElapsedBreakerPauses`). A node paused BY THE BREAKER stays `paused` forever otherwise — the eval loop only looks at active/warmup nodes, so a paused node can never accumulate a healthy streak (latch bug). With the flag on, once a trip's cooldown elapses the sweep returns the node to HALF-OPEN (probe) service: 3 healthy windows fully reset it, one breach re-trips. Human-owned pauses are NEVER touched (requires the audit-row `system:circuit-breaker` actor stamp AND a correlated `ip_actions` breaker-trip row). Root cause of the 2026-05-25→07-11 SES+Mailgun outage: both nodes breaker-tripped (SES complaint 0.13%>0.1%, Mailgun bounce 3.01%>3%) with this flag unset → 6.5 weeks of 100% SMTP-only sending while the Mailgun 90k/mo plan sat idle. Guard: `script/test-circuit-breaker-auto-recovery.ts` |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | `true` (secure) | TLS cert validation on the SMTP relay leg (`providers/smtp.ts`, both implicit-TLS:465 and STARTTLS:587 upgrade). Loopback relays (`127.0.0.1`/`localhost`) are ALWAYS exempt (the OVH box's own Postfix presents a self-signed cert over a trusted local socket). **DEPLOY RISK**: if a *remote* relay presents a self-signed / hostname-mismatched cert, sends to it will start failing with a TLS error after this rolls out — set `SMTP_TLS_REJECT_UNAUTHORIZED=false` (and ideally fix the cert) to restore. Pre-2026-06-10 behavior was the equivalent of always-`false` (any cert accepted → MITM-able). |

## Pre-deploy supplementary checks
Beyond the 32-suite regression gate in `replit.md`, two checks must also pass before SCP-ing a build:

- **OVH sender-alignment check** — verifies the 4-way `sender_domain ↔ smtp_bind_address ↔ smtp_helo_name ↔ SPF/PTR` alignment; nonzero exit on any mismatch:
  ```
  export SSHPASS="$OVH_SSH_PASSWORD"; npx tsx script/check-ovh-sender-alignment.ts
  ```
- **Bundle-vs-deploy drift check** (run AFTER any SCP) — confirms the live OVH bundle byte-matches what `npm run build` produces from current `server/` source; catches the "edited source, forgot to SCP rebuild" failure mode that previously hid the missing Promotions Feed page for 24h:
  ```
  export SSHPASS="$OVH_SSH_PASSWORD"; npx tsx script/check-bundle-matches-deploy.ts
  ```
  Compares sha256 of `dist/index.cjs`, `dist/public/index.html`, and a `(filename:size)` listing of `dist/public/assets/`. Skips gracefully (exit 0) if SSH unreachable so it's safe in local pre-commit hooks. Stale assets on the remote (orphaned hashed bundles from prior builds) trip the assets-listing check and must be cleaned up before redeploy.

## Production data sanity probe
Separate from the deploy gate — run on-demand or via daily cron:
```
ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-prod-data-sanity.ts
```
Asserts on LIVE prod data (last 1h window): P1 `sending_domain_id` NULL ratio < 1%, P2 `events.meta.openSource` missing ratio < 5%, P3 bounce→suppression ratio ≥ 50%, P4 24h delivery rate ≠ exactly 100.000% (perfect 100 at platform volume implies the failure-class denominator is broken — was a pre-existing bug 2026-05-22, **FIXED 2026-06-13**: `getDashboardStats` now divides `deliveredCurrent` by `transportAttempts = sent + failed_transport`, guarded by `script/test-delivery-rate-includes-failed-transport.ts` in the deploy gate; live 24h rate is now ~65% not 100%). Probes auto-SKIP on insufficient window volume (< MIN_ROWS). Exits 0 on pass/skip, 1 on confirmed regression. **Not in deploy gate today** (hits live prod data / volume-dependent); the delivery-rate denominator itself is now guarded statically by `delivery-rate-includes-failed-transport` which IS in the gate.

## Stack
Express (Node.js) + React/shadcn-ui + Drizzle ORM + Esbuild + PM2.

## Where things live
- `client/`: React frontend
- `server/`: `db.ts`, `routes.ts`, `storage.ts`, `index.ts` (entry + global auth at `:317`)
  - `utils/`: `sns-verify`, `brain-callback`, `campaign-status`, `event-writer`, `brain-payload-consistency`, `unsubscribe-token`, `webhook-dedup`, `callback-stats`, `webhook-stats`, `queue-stats`, `heartbeat`
  - `providers/`: `smtp` (DKIM dual-sign), `ses`, `mailgun`, `sendgrid`
  - `services/`: `multi-node-processor`, `brain-queue-worker`, `routing-engine`, `provider-roi-optimizer`, `auto-sender`, `delivery-test-scheduler`, `gmail-delivery-test`, `gmail-oauth`, `brain-bridge`, `queue-expiry-sweeper`, `event-inbox-processor`, `ip-reputation`, `reputation-monitor`, `infrastructure-lifecycle-manager`, `dmarc-reports`, `warmup-scheduler`
  - `api/webhooks/`: `mailgun.ts`, `sendgrid.ts`, `shared.ts`
- `shared/schema.ts`: Drizzle schema (source of truth)
- `drizzle/migrations/`: manual SQL migrations
- `ecosystem.config.cjs`: PM2 config
- `script/`: validators, regression tests, deploy helpers, DKIM rotation (`rotate/promote/check-dkim-key.ts`)
- `CHANGELOG.md`: dated forensic record of past incidents/fixes

## Architecture
- **4-layer campaign status gates**: route, storage, claim-time SQL, dispatch-time — non-sendable campaigns can't slip through.
- **Engagement-driven + ISP-aware routing**: `provider-roi-optimizer` weights by quality, not pure cost.
- **Atomic ops**: queue claim, counter increments, GDPR purges use `FOR UPDATE SKIP LOCKED` or single-statement CTE. Mailgun/SendGrid/SES delivered handlers all use single-CTE `UPDATE send_queue ... RETURNING` joined to `UPDATE campaigns SET delivered_count` — never two separate writes.
- **Pino + PII redaction + in-memory trace corridors** (GDPR/PCI compliant).
- **Graceful drain on SIGTERM** — single unified handler in `server/index.ts:627+`: flag shutdown → stop dispatchers → wait ≤25s in-flight → stop callback/inbox workers → flush event-writer → close HTTP+pg → exit. `/api/health` returns 503 throughout (don't "fix" it to 200 — the 503 is the contract that lets pm2/LB cut traffic before SIGKILL).
- **Crash-safe event outbox** (Phase 1 wired, Phase 2 pending): `event_inbox` table + `event-inbox-processor.ts` worker, `FOR UPDATE SKIP LOCKED` drain with exp backoff (8 attempts → `dead`).
- **Worker liveness via heartbeat registry** (`server/utils/heartbeat.ts`): each worker calls `registerExpectedWorker(name)` at startup + `recordHeartbeat(name)` ONLY at end-of-success path (NEVER on entry — on-entry beats hide infinite-error loops; idle ticks must still beat). `/api/health` 503s when any worker stale (auto_sender 60s, brain_worker 45s, callback_outbox 60s, event_inbox 60s) for 2 consecutive polls.
- **Warmup post-active cap auto-promotion** (`warmup-scheduler.promoteActiveDomainCaps`, daily): for each domain in active/ready, multiply `hard_daily_limit` 2x/day for 14 days post-`warmup_activated_at`, capped at 7500. Day-0 limit floors to day-1.
- **Quarantine auto-detach** (`storage.updateDomain` hook): on transition to `quarantined`/`burned`, single SQL strips ID from every active campaign's `domain_ids` jsonb. Fire-and-forget.
- **DKIM rotation** (operator-driven, dual-sign in flight — `smtp.ts assembleEmailData`): `rotate-dkim-key.ts` stages pending key + publishes TXT; ≥4h wait; `promote-dkim-key.ts` byte-compares public key from DNS against expected, then atomic swap + audit. `check-dkim-rotation.ts` is read-only triage.

## Gotchas

### Webhook signatures
- **Mailgun `MAILGUN_WEBHOOK_SIGNING_KEY` ≠ `MAILGUN_API_KEY`** — use the HTTP webhook signing key from Mailgun dashboard → Sending → Webhooks. `server/api/webhooks/mailgun.ts` requires it and does NOT fall back to `MAILGUN_API_KEY`. Loud warn on boot if unset; grep `[Mailgun Webhook] WARN: MAILGUN_WEBHOOK_SIGNING_KEY is unset` in `pm2 logs mailforge`.
- **Mailgun account-level webhook URL**: `https://admin.play-777-now.com/api/webhooks/mailgun`. Description: `mailforge-prod`. Events: **Select all** (anything less starves `provider-roi-optimizer`).
- **Deploy step for `MAILGUN_WEBHOOK_SIGNING_KEY`**: lives in `/home/ubuntu/mailforge/.env.production` on OVH. After editing: `pm2 restart mailforge --update-env && pm2 save` (the `--update-env` flag is required — plain `pm2 restart` re-uses the last-loaded env). Verify: `pm2 env mailforge | grep MAILGUN_WEBHOOK_SIGNING_KEY` and `pm2 logs mailforge --lines 0 | grep "POST /api/webhooks/mailgun"` (expect 200, not 403).

### OVH IP infrastructure (re-verified 2026-05-09)
- **Per-IP separation IS wired via `content_filter` in `master.cf`, NOT via `transport_sender_domains`**. The 9 mailforge nodes connect to `127.0.0.1:{10013,10204,10205,10207,10210,10182,10183,10184,10018}` on the VPS1 postfix relay. Each smtpd listener has `-o content_filter=smtpXXX:` which reroutes through a smtp client transport whose `smtp_bind_address` is the dedicated outbound IP and whose `smtp_helo_name` is the matching `mail.<domain>`. Per-port → per-IP isolation is real, as long as the IP is bound to `ens3`.
- **Defense-in-depth sender map**: `/etc/postfix/sender_transport` (hash) wired via `sender_dependent_default_transport_maps`. Maps the 4 active dedicated-IP domains to their transport; everything else falls through to default (`.13`/`mail2.play-777-now.com`).
- **Per-IP HELO assignments live in the DB**: canonical mapping is `sending_domains.{outbound_ip, postfix_transport, listener_port, helo_hostname}`. To see live state: `ALLOW_PROD_DB_FROM_DEV=true npx tsx script/gen-postfix-sender-config.ts /tmp/postfix-config-out`. Drift caught by `script/check-ip-helo-alignment.ts` (DB ↔ master.cf ↔ sender_transport ↔ ens3 ↔ netplan ↔ Cloudflare A — non-zero exit on any mismatch). Routing a domain through an IP whose HELO doesn't match its SPF tanks deliverability.
- **Adding a new dedicated-IP domain** (post-T-21, DB-driven): (1) order/attach OVH failover IP; (2) `UPDATE sending_domains SET outbound_ip='…', postfix_transport='smtpNNN', listener_port=10NNN, helo_hostname='mail.<domain>' WHERE domain='<domain>';`; (3) `npx tsx script/deploy-t6-dedicated-ips.ts --apply` (Cloudflare A flip); (4) `bash script/deploy-ovh-sender-transport.sh` (idempotent — netplan, master.cf transport+listener, postmap sender_transport, reload postfix); (5) PTR via `OVH_API_REGION=ovh-ca npx tsx script/fix-ovh-ptr.ts --apply`; (6) verify: `check-ip-helo-alignment.ts` + `check-ptr-ovh.ts` + `check-spf-ovh.ts`.
- **Retired sender**: `canada777.store` lost authoritative DNS and was retired on 2026-09-06. Node 12 is operator-paused; its dedicated assignment fields and the `smtp182`/port-10182 Postfix routes are removed. IP `51.79.35.182` remains attached but is not routable by MailForge. Restore DNS/SPF/PTR before recreating the DB-driven transport. The other 7 dedicated-IP routes pass the four-way alignment gate.
- **Received-from-127.0.0.1 header** is intrinsic to the relay setup — stripped on the relay via `bash script/deploy-ovh-header-checks.sh` (idempotent — installs `/etc/postfix/header_checks_smtp_out` + wires `smtp_header_checks = regexp:...` in main.cf). Re-run after any postfix config wipe.

### Campaign status & resume
- **`auto-sender.processCampaign` only GROWS `total_recipients`** — resuming a paused campaign with stale `total_recipients` previously shrank audience to live-queue depth, then `completeCampaignOrRollover` flipped status back to `'sent'`. To resume paused: re-enqueue contacts FIRST, then flip status.
- **Stale `total_recipients` inflates "remaining" math** for paused campaigns >30 days old. Cross-check: `SELECT COUNT(*) FROM contacts WHERE brand_id=X AND status='active' AND id NOT IN (SELECT contact_id FROM events WHERE campaign_id=Y AND event_type='sent')`.
- **Status transitions are atomic + audited**: PATCH `/api/campaigns/:id` (`server/routes.ts:2239`) uses conditional `UPDATE … WHERE id=? AND status=fromStatus` (HTTP 409 on stale-read). All internal paths write `audit_log` with `ipAddress` encoding provenance.

### Routing & dispatch
- **DB `routing_rules` overrides ALL in-code routing**, including ROI/capacity-weighted dispatch. `brain-queue-worker.ts:512-586` filters `nodeIds` BEFORE handoff. **When triaging "weights aren't being respected": `SELECT * FROM routing_rules WHERE is_enabled=true ORDER BY priority DESC` FIRST.** Rule cache TTL 60s.
- **Brain-pushed domain selection bypasses warmup-status filter** — `multi-node-processor.ts ~L2039` selects from `campaign.domain_ids` directly. Dispatcher itself enforces `warmupStatus !== quarantined/burned` and `hardDailyLimit > 0`. Any new domain-selection path must replicate.
- **Gmail capacity-weighted dispatch** (`multi-node-processor.ts:1975+`): distributes Gmail across SES + Mailgun + SendGrid proportional to `s.remaining`. If `candidatesConsidered=1` despite multiple active API nodes, suspect `ispBlockedNodes` or a `routing_rules` filter.
- **`getOptimalProviderWeights()` cached 60s** — invalidate by waiting 60s OR pm2 restart.
- **`routing_rule_pool_collapsed`/`_emptied` warns** — single point of failure for capacity-weighted dispatch.
- **Outlook ISP whitelist allows only node 4 (SES)** — unpausing other nodes won't help Outlook deliverability.
- **Brain volume drops are usually per-user frequency caps** (Brain caps 3/day per user per segment), not mailforge — check `pm2 logs brain` for `PER-USER FREQUENCY CAP`.

### Failure taxonomy (T003 / 2026-05-19)
- **`send_queue.failure_class`** (text, nullable) classifies every `status='failed'` row into `failed_transport | suppressed | policy_blocked | capacity_expired`. SLO denominator (`/api/health` node `failure_rate`, dashboards) counts ONLY `failed_transport`. The other three are deliberate skips (suppression sweep, internal policy block) or the P1 6h capacity-expired escape valve — counting them inflated the metric and masked real transport health.
- **Auto-stamped at the storage edge**: `storage.updateQueueItem` runs `classifyFailure(error)` from `server/utils/failure-class.ts` whenever a caller writes `status='failed'` without an explicit `failureClass`. Explicit overrides (e.g. P1's `'capacity_expired'`) are respected. This means the 23 status='failed' write sites do NOT need per-site edits — but any new code path that bypasses `updateQueueItem` (direct `db.update(sendQueue)` / raw SQL) must stamp `failure_class` itself or rely on the migration's heuristic backfill catching it post-hoc.
- **Heuristic is single-sourced**: the regex set in `classifyFailure` and the SQL CASE in `drizzle/migrations/manual_failure_class_20260519.sql` are identical patterns — `script/test-failure-taxonomy.ts` section [D] locks the parity. If you rename a failure error string (e.g. `"Recipient suppressed"` → something else), update `failure-class.ts` AND re-run the regression — sections [A]+[C] will fire if the new string lands in the wrong bucket.

### Data integrity (live rules; full incidents in CHANGELOG)
- **`send_queue.contact_id` is now a real FK with ON DELETE CASCADE** (`manual_send_queue_fk_20260507.sql`). Pre-FK app-layer hardenings (`storage.deleteContact` deletes send_queue first inside tx with `SELECT … FOR UPDATE`; `storage.createQueueItem` uses `INSERT … SELECT … WHERE EXISTS`; `storage.updateQueueItem` strips `contactId`/`campaignId`) remain as defence in depth.
- **Schema-drift in storage.ts silently corrupts metrics** — always cross-check storage queries against `psql … \d <table>`. Weekly predicates use half-open windows `[weekStart, weekStart+7d 00:00:00)`.

### Security (live rules; full incidents in CHANGELOG)
- **Node credentials sanitized in API responses** (`sanitizeNodeForResponse` in `server/routes.ts:1759`) — strips `password`/`apiKey`/`dkimPrivateKey`/`smtpPassword`, replaces with `has*` booleans, applied to all `/api/nodes*` routes. Regression: `script/test-node-secret-redaction.ts`. **Edit-dialog write-only contract** (`client/src/pages/nodes.tsx:441-487`): because secrets are no longer in GET responses, `openEditDialog` resets `password`/`apiKey` to `""` and `onSubmit` strips empty strings from the PATCH body. Do NOT "fix" the dialog by re-populating from the response.
- **Unsubscribe token entropy**: `server/utils/unsubscribe-token.ts` HMAC-SHA256 tokens are full-length 64 hex / 256 bits. Verify path still accepts legacy 16-char tokens (sunset window — `getUnsubscribeTokenStats().legacyTokenAccepted` tracks; can delete legacy branch after 30d at zero). DO NOT shorten new tokens.
- **Auditors don't see global auth middleware** at `server/index.ts:317`. False positives from Qwen/gpt-5.5: `gdpr-purge`, `promotion-shield`, DELETE `/contacts/:id`, `/deploy/ovh*`. Verify with unauthenticated `curl` returning 401 before "fixing". Audit tools have ~70% false-positive rate — treat as advisory; cross-validate with architect.
- **Auditors flag atomic SQL as non-atomic**: `UPDATE nodes SET sent_today = COALESCE(sent_today,0)+1 WHERE id=?` IS atomic in Postgres. Don't change.
- **PM2 secrets live in `/home/ubuntu/mailforge/.env.production`** (chmod 600, ubuntu:ubuntu) — moved out of `ecosystem.config.cjs` 2026-05-09. Secret value rotation still pending — every key in `.env.production` should be considered exposed. After rotating: edit `.env.production` (preserve 0600), then `pm2 delete mailforge && pm2 start ecosystem.config.cjs && pm2 save`.
- **Service-to-service from Brain uses `BRAIN_API_KEY` env var**, distinct from `api_keys` table.
- **Gmail Test OAuth refresh token expires often** — re-auth at `https://admin.play-777-now.com/auth/google`.
- **Dev→prod read-only race**: `server/db.ts` connect handler emits `SET default_transaction_read_only = off` when `ALLOW_PROD_DB_FROM_DEV=true` or NODE_ENV=production. Without it OVH role-level read-only silently ROLLBACKs every COMMIT.

### Host watchdog (independent of Brain)
- **`/usr/local/sbin/mailforge-watchdog.sh` runs every minute via `/etc/cron.d/mailforge-watchdog`**. Pings `http://127.0.0.1:5000/api/health` with 8s timeout. **Port fixed 2026-07-11**: the script previously pinged `:5001`, which is the **Brain** app (`/var/www/brain`, PM2-independent) — so it monitored Brain's liveness while its recovery action restarts *mailforge* (a dead mailforge would never be detected; a dead Brain would restart-loop mailforge). MailForge listens on **:5000** (`PORT=5000` in `.env.production`); nginx routes admin-domain `/api/unsubscribe`, `/api/t/`, and several webhook paths to Brain `:5001` **intentionally**, while tracking domains (`t.*`) route `/unsubscribe` + `/api/unsubscribe` to mailforge `:5000` — do not "fix" the admin-domain 5001 routes. **Liveness model**: any HTTP response (2xx/3xx AND 401/403) counts as alive — the global auth returns 401 to unauth `/api/health`, but the 401 itself proves Express is up. Only 5xx + connect-refused (`000`) count as DEAD. **Do NOT switch to `/healthz`/`/__health`/`/ping`** — they're caught by the Vite SPA catch-all. After 3 consecutive DEAD: `pm2 restart mailforge --update-env && pm2 save`, log to `/var/log/mailforge-watchdog.log`, POST to `OPS_ALERT_WEBHOOK_URL` if set.

### Deployment & shutdown
- **`ecosystem.config.cjs` `script` path must match build output** (`dist/index.cjs`). New npm deps must be added to `script/build.ts` allowlist or PM2 restarts fail.
- **`sshpass -e` requires `SSHPASS` exported in same shell**. Inline `SSHPASS=… sshpass …` silently fails. Always `export SSHPASS="$OVH_SSH_PASSWORD"` first; verify SCP via `md5sum`.
- **Never call `process.exit()` from worker code** — bypasses unified SIGTERM handler. Emit SIGTERM via `process.kill(process.pid, 'SIGTERM')` or just return/throw.
- **Workers must respect their stop fns**: `auto-sender.stopAutoSender()` and `brain-queue-worker.stopBrainQueueWorker()` set `stopRequested=true` and clear `allTimers`. Track every `setTimeout`/`setInterval` via the module-level `allTimers` Set.
- **`event_inbox` rows are durable across restarts**. Check `SELECT status, COUNT(*) FROM event_inbox GROUP BY status`. `dead` rows need manual triage.
- **Host disk and full-process recovery**: PostgreSQL lives on the separate OVH data volume, both root and database-volume alarms fire at 85%/92%, and the PM2 restore snapshot must contain both MailForge and Brain. See `docs/ovh-disk-and-pm2-recovery.md`; never overwrite the full dump after starting only MailForge.

### Open tracking & bounce events (2026-05-16)
- **Open classifier is 3-class** (`shared/bot-detection.ts` → `classifyOpenSource(ua) → 'human'|'machine'|'bot'`). `human` counts toward engagement; `machine` (Gmail Image Proxy, Yahoo/Bing prefetch, Outlook image loader) confirms delivery but NOT engagement; `bot` (scanners: Proofpoint/Mimecast/Barracuda/FireEye + curl/python-requests + generic crawler/spider/scanner) is dropped from both. The pre-2026-05-16 binary `isBot` flag is still written to `events.meta.isBot` for back-compat (1000+ dashboards still filter on it via the `isBotOpenLegacy()` shim — `machine` returns `true` here so prefetch stays excluded from legacy engagement queries). Locked in by `script/test-open-pixel-bot-filter.ts` (43 cases). **Do NOT** collapse back to a binary classifier — every Gmail recipient's Image Proxy hit will then collide with Proofpoint and `humans=0` returns across the fleet.
- **Bounce/complaint event mirroring** (`server/utils/event-mirror.ts → mirrorBounceOrComplaint`) — every Mailgun/SendGrid/SES webhook handler that flips `send_queue.status` to `bounced`/`failed`(permanent)/`complained` ALSO writes a row to `events` keyed `(send_queue_id, event_type)`. Idempotent via `INSERT … WHERE NOT EXISTS` so webhook replay never double-writes. Before 2026-05-16 these rows were missing → `events.bounced` had 0 rows while `send_queue.failed` had 93,976 in 3d, breaking every delivery-rate denominator. Locked by `script/test-bounce-event-mirror.ts`.
- **Mailgun double open-tracking gotcha**: if "Open tracking" is ON in the Mailgun dashboard per-domain settings, Mailgun strips our `<img>` pixel and substitutes its own, then under-fires. Symptom: MG open rate ≪ SES open rate on similar volume. Triage with `ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-mailgun-open-tracking.ts` (exits 1 with the dashboard URL when MG opens fall below 5% of SES on ≥5k sends). Fix is dashboard-only — Mailgun → Sending → Domain settings → per active domain → Open tracking → OFF. Our pixel + webhook ingest already own opens.

### Brain callback observability
- **`/api/health` will NEVER 503 for callback / webhook / queue failures** — only stale workers or shutdown. Look for `callbackHealth.degraded:true`, `webhookHealth.degraded:true`, or `queueHealth.degraded:true` in JSON body.
- **Alert cadence: entry + max once/60s while still degraded** — anti-flap is intentional, prevents the 5-day blind spot the May 2026 phantom 401 storm caused.
- **Detail endpoints** (`brainApiAuth`, 5s cache): `GET /api/v1/callbacks/health` (callbacks), `GET /api/v1/webhooks/health` (inbound webhooks). Both return `{degraded, failRatio5m, window5m, window1h, byHost, thresholds, dbGauges}`. `dbGauges` reads `brain_callback_outbox` directly (durable).
- **Triage**: (1) curl `/api/v1/callbacks/health` → check `dbGauges.failed.count` + `pending.oldestAgeSeconds`. (2) `pm2 logs mailforge | grep callback_failed`. (3) `SELECT status, COUNT(*) FROM brain_callback_outbox WHERE created_at > NOW() - INTERVAL '1 hour' GROUP BY status`.
- **401 / 5xx / network errors auto-retry** (post-2026-05-27 incident — `callback-outbox-worker.ts isPermanentCallbackStatus`): only `{400, 403, 404, 410, 422}` are terminal. 401, 408, 429, 5xx, ECONNRESET, ECONNREFUSED all retry on the 60s → 5m → 30m → 2h backoff curve (`MAX_ATTEMPTS=5`, ~2h40m to dead). Brain deploy gaps / key rotations / secret resyncs now self-heal — manual `UPDATE brain_callback_outbox SET status='pending'` SQL is **no longer needed** for these failure modes. If a future incident does require manual reset (e.g. >2h40m outage), the SQL pattern is: `UPDATE brain_callback_outbox SET status='pending', attempts=0, last_error=NULL WHERE status='failed' AND (last_error LIKE 'HTTP 401%' OR last_error LIKE 'HTTP 408%' OR last_error LIKE 'HTTP 429%' OR last_error LIKE 'HTTP 5__%' OR last_error LIKE '%(max attempts%') AND created_at > NOW() - INTERVAL '48 hours'`. **Do not reset rows whose `last_error` is `HTTP 400/403/404/410/422 (permanent)`** — those are real Brain-side validation failures that will fail identically on replay. Locked by `script/test-callback-retry-classification.ts`.

## OVH operational scripts (read-only)
- `script/check-ptr-ovh.ts` — PTR/FCrDNS validator with relay-IP overlay.
- `script/check-spf-ovh.ts` — SPF expander (recursive, RFC 7208 lookup limit, CIDR-aware) with relay-IP overlay.
- `script/check-ip-helo-alignment.ts` — DB ↔ master.cf ↔ sender_transport ↔ ens3 ↔ netplan ↔ Cloudflare A drift detector.
- `script/check-dkim-rotation.ts` — DKIM TXT live/missing per (selector, domain) pair.
- `/api/v1/ovh/health` (brainApiAuth, 30s cache) — fleet summary + per-IP scorecards + recommendations.

## Pointers
- DB schema: `drizzle/schema.ts` + `shared/schema.ts`
- API contracts: `server/routes.ts`
- Audit reports: `audit-deliverables/`
- Cloudflare DNS: automated DNS + tracking domain setup
- Historical incidents/fixes: `CHANGELOG.md`
