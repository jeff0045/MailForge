# MailForge Full Bottom-to-Top Audit Runbook

## Purpose

This is the authoritative procedure for auditing MailForge from its lowest infrastructure layer to its highest product layer.

It is designed to answer four questions:

1. Is the current system secure, correct, reliable, and recoverable?
2. Can every important behavior be traced from input to durable state to output?
3. Which dependencies, designs, operational practices, or product areas should be upgraded?
4. Is there enough evidence to approve a production deployment?

This is not merely a source-code review. MailForge is a stateful email-delivery system with asynchronous workers, provider webhooks, PostgreSQL queues, external DNS and mail infrastructure, and a separate Brain service. A complete audit must examine code, configuration, database integrity, runtime behavior, infrastructure, and operational recovery.

## Non-negotiable audit rules

### Evidence before conclusions

Every finding must include:

- Exact file and line, command output, query output, or runtime observation
- A concrete failure scenario
- Affected component and estimated blast radius
- Confidence level
- Recommended remediation
- A regression or verification method

Do not file a finding based only on the output of an LLM, scanner, linter, or dependency tool. Reproduce or verify it against the current code and system behavior.

### Production is read-only by default

An audit must not:

- Deploy code
- Restart PM2, PostgreSQL, nginx, Postfix, or Brain
- Run database migrations
- Modify production rows
- Trigger real bulk sends
- Replay provider webhooks into live endpoints
- Change DNS, PTR, SPF, DKIM, DMARC, or provider settings
- Print secret values
- Delete logs, queues, events, contacts, or campaign history
- Run unbounded queries against large production tables

Any production mutation requires a separate approved change plan with backup, rollback, abort thresholds, and post-change reconciliation.

### Protect email recipients

Never weaken or bypass:

- Unsubscribe protection
- Bounce and complaint suppression
- Global and brand suppression
- Marketing eligibility
- Promotion Shield
- Campaign state gates
- Domain quarantine or burn state
- Provider limits
- Idempotency and duplicate-send protection

Use synthetic recipients and isolated test campaigns for active delivery testing.

### Protect secrets and personal data

- Check only whether required environment keys are present; never print their values.
- Redact recipient addresses, names, tokens, provider IDs, and message bodies from evidence.
- Do not paste `.env.production`, PM2 environment dumps, connection strings, API headers, or webhook signatures into reports.
- Treat old reports and logs as potential secret and PII sources.

## Audit modes

### Mode A — Repository-only

Safe for routine development. Reviews local source, schema, tests, build output, dependencies, and documentation.

### Mode B — Read-only production verification

Adds bounded database queries, health endpoints, process inspection, DNS checks, provider configuration verification, disk checks, and log sampling.

### Mode C — Controlled active verification

Adds synthetic webhook fixtures, isolated queue concurrency checks, restore exercises, and test-recipient delivery. Run only with an approved change window and explicit limits.

Record the selected mode at the top of the audit report. Never silently expand from one mode to another.

---

# Part I — Audit preparation

## 1. Establish audit identity and scope

Record:

- Audit date and timezone
- Auditor
- Repository revision or checkpoint
- Audit mode
- Environment: local, staging, production, or combination
- Included services: MailForge, Brain integration surface, PostgreSQL, PM2, nginx, Postfix, providers, DNS
- Explicit exclusions
- Production observation window

Freeze the reviewed revision. If code changes during the audit, either restart affected checks or document which evidence belongs to which revision.

## 2. Create an evidence directory

Use a dated local directory that is not committed:

```bash
AUDIT_ID="$(date -u +%Y%m%dT%H%M%SZ)"
AUDIT_DIR="/tmp/mailforge-audit-$AUDIT_ID"
mkdir -p "$AUDIT_DIR"
printf '%s\n' "$AUDIT_DIR"
```

Store command output there after reviewing it for secrets and PII. The final sanitized report may be copied to `audit-deliverables/`.

## 3. Capture repository inventory

```bash
git status --short
git rev-parse HEAD
node --version
npm --version
find client server shared drizzle script scripts docs -type f | sort
find script -maxdepth 1 -type f -name 'test-*.ts' | sort
```

Verify:

- Unexpected generated files are not committed.
- Audit scripts and documentation still point to files that exist.
- The test inventory has not silently shrunk.
- Build and deployment entry points agree.

## 4. Review historical context

Read:

- `replit.md`
- `docs/operations.md`
- `docs/ovh-deployment-playbook.md`
- `CHANGELOG.md`
- `.agents/memory/MEMORY.md` and only relevant linked topic notes
- Recent reports in `audit-deliverables/`

Historical findings are not automatically current findings. Confirm each against current code and runtime evidence.

---

# Part II — Automated baseline

Run the automated baseline before manual review. A failure here helps prioritize the deeper audit, but it does not replace it.

## 5. Clean dependency installation review

Do not change dependency versions during the audit.

Check:

```bash
npm ls --depth=0
npm outdated
```

If a clean-install verification is required, use the package-management procedure for this Replit environment rather than inventing a virtual environment or container workflow.

Record:

- Missing or invalid dependency tree entries
- Direct packages with major updates
- Abandoned packages
- Runtime-version incompatibilities
- Packages used in production but incorrectly classified

## 6. Type checking

```bash
npm run check
```

Pass condition: exit code 0.

For every error, classify it as:

- Real production defect
- Test/tooling defect
- Environment mismatch
- Dead code
- Known debt with an owner and deadline

Do not normalize a permanently failing typecheck.

## 7. Production build

```bash
npm run build
```

Verify:

- `dist/index.cjs` is generated.
- `dist/public/index.html` is generated.
- Frontend hashed assets are generated.
- Build output contains no secret values or local-only URLs.
- The PM2 entry point still matches `dist/index.cjs`.
- Required server dependencies are included by `script/build.ts`.

The frontend and backend artifacts must both be considered. A server-only deployment can leave the production UI stale.

## 8. Full regression gate

The canonical command currently lives in `replit.md` under **Regression tests**. Run that exact command rather than maintaining a second stale suite list here.

Expected characteristics:

- Approximately 85 `script/test-*.ts` files exist, although the canonical deploy gate may intentionally select fewer.
- The gate can take about ten minutes.
- `capacity-defer` may finish assertions before its database pool releases; do not kill it prematurely.
- Some tests require `ALLOW_PROD_DB_FROM_DEV=true` and use isolated temporary tables.

Capture:

- Start and finish time
- Every suite name
- Exit status
- Failure output
- Whether any suite was skipped

Pass condition: every canonical suite exits 0 and no expected suite silently disappears.

After the canonical gate, compare it with the discovered inventory:

```bash
find script -maxdepth 1 -type f -name 'test-*.ts' -printf '%f\n' | sort
```

Review every test not included in the canonical gate. Decide whether it is obsolete, unsafe for routine execution, or missing from the gate.

## 9. Existing deep LLM audit

The configured **Deep Audit** workflow runs:

```bash
python3 -u .local/run_full_audit.py
```

This tool:

- Reviews a fixed list of high-risk backend files
- Splits large files into bundles
- Sends bundles to an external audit model
- Writes a Markdown report under `/tmp`

Limitations:

- It does not review the entire repository.
- It does not run tests or runtime probes.
- Its file list can become stale.
- Cross-bundle behavior may be misunderstood.
- Historical false-positive rates are high.
- A missing file is skipped rather than failing the audit.
- Output is advisory until independently verified.

For each generated finding:

1. Open the current cited code.
2. Verify surrounding authentication and call paths.
3. Search for existing guards and tests.
4. Reproduce the failure if safely possible.
5. Reject duplicates and speculative findings.
6. Promote only verified findings into the final report.

## 10. Dependency and source security scans

Run the project security-scan procedure when a formal security audit is in scope. Include:

- Dependency vulnerability audit
- Static application security scan
- Secret and sensitive-data scan

Review findings for:

- Reachability in production
- Existing compensating controls
- False matches in fixtures and documentation
- Whether a leaked value is real, current, and rotated

Any confirmed live credential exposure is a stop-deploy issue.

---

# Part III — Bottom-to-top manual audit

Perform sections 11–27 in order. Each layer depends on assumptions established below it.

## 11. Host, disk, and filesystem

### Review

- Root and data-volume capacity
- Inode capacity
- Largest directories and growth rate
- PostgreSQL data volume
- PM2, PostgreSQL, nginx, system journal, and application log rotation
- Temporary-file cleanup
- File ownership and restrictive permissions
- Backup location and whether it shares the failure domain

### Read-only commands

```bash
df -h
df -i
du -xhd1 / 2>/dev/null | sort -h
du -xhd1 /var 2>/dev/null | sort -h
du -xhd1 /home 2>/dev/null | sort -h
logrotate --debug /etc/logrotate.conf
```

Do not run `vacuumdb --full`, delete WAL, remove PostgreSQL files, or delete history as part of an audit.

### Fail conditions

- Filesystem lacks safe growth headroom.
- Disk alerts are absent or untested.
- Logs can grow without bounds.
- Backups live only on the same disk.
- Restore capacity is smaller than the current dataset.
- Runtime state can be erased by disk exhaustion.

## 12. Operating system and service management

### Review

- Security updates and supported OS/runtime versions
- Service users and privileges
- PM2 process ownership
- Duplicate PM2 daemons or duplicate MailForge/Brain workers
- Startup persistence
- Graceful shutdown timing
- Watchdog correctness
- Resource limits

### Evidence

```bash
pm2 jlist
pm2 status
systemctl status postgresql
systemctl status nginx
ss -lntp
ps auxww
```

Expected topology:

- MailForge listens on port 5000.
- Brain listens on port 5001.
- Production MailForge runs as a single instance.
- PM2 startup state contains the intended complete process set.

Duplicate worker instances are a critical risk because they can produce duplicate sends and conflicting schedulers.

## 13. Network, nginx, TLS, and Postfix

### Review

- Public ingress routes
- Reverse-proxy boundaries between MailForge and Brain
- TLS versions, certificate expiry, and redirects
- Request-size and timeout limits
- Tracking and unsubscribe domains
- Postfix listener-to-IP separation
- HELO, PTR, SPF, DKIM, and DMARC alignment
- Firewall exposure

Use the supplementary alignment tools documented in `docs/operations.md`.

Pay special attention to intentional routing differences:

- Port 5000 is MailForge.
- Port 5001 is Brain.
- Some admin-domain routes intentionally reach Brain.
- Tracking-domain unsubscribe routes must reach MailForge.

Do not label those routes incorrect without tracing the complete nginx configuration and application contract.

## 14. Secrets and configuration

### Review

- Required keys are present in the intended environment.
- No secret is stored in source, PM2 ecosystem code, reports, or logs.
- Production files have restrictive ownership and mode.
- Key rotation procedures are documented and tested.
- Brain and MailForge agree on shared authentication material.
- Provider webhook signing secrets are distinct from API credentials where required.
- Feature flags have documented defaults, owners, and rollout states.

Safe presence check pattern:

```bash
for key in ADMIN_PASSWORD SESSION_SECRET BRAIN_API_KEY; do
  if printenv "$key" >/dev/null; then
    printf '%s=PRESENT\n' "$key"
  else
    printf '%s=MISSING\n' "$key"
  fi
done
```

Never use commands that print the values.

For a newly added production environment key, verify its name exists in both PM2 metadata and the running process environment without printing the value. Existing operational documentation explains why a fresh PM2 start may be required.

## 15. Database platform and recovery

### Review

- PostgreSQL version support
- Connection limits and pool sizing
- Statement and lock timeouts
- Transaction isolation assumptions
- Backup frequency and off-host storage
- Point-in-time recovery capability
- Restore test evidence
- Vacuum/analyze health
- Table/index bloat
- Long-running and blocked transactions
- Disk growth by relation

### Bounded read-only queries

```sql
SELECT version();
SELECT current_database(), current_user;
SELECT state, count(*) FROM pg_stat_activity GROUP BY state;
SELECT relname, n_live_tup, n_dead_tup
FROM pg_stat_user_tables
ORDER BY n_dead_tup DESC
LIMIT 30;
SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_catalog.pg_statio_user_tables
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 30;
```

Do not run broad `COUNT(*)` queries on large tables without an index-supported predicate and an execution-plan review.

## 16. Schema, migrations, constraints, and indexes

Primary sources:

- `shared/schema.ts`
- `drizzle/schema.ts`
- `drizzle/migrations/`

### Review

- Schema definitions match production.
- Every migration is ordered, idempotent where intended, and reversible or recoverable.
- Foreign keys protect ownership and lifecycle relationships.
- Unique constraints enforce idempotency.
- Status fields have controlled transitions.
- Timestamp semantics and timezones are consistent.
- JSON fields are validated before use.
- Hot queries have supporting indexes.
- Retention policies exist for high-growth operational tables.
- Deletion behavior preserves compliance requirements.

### Required drift checks

Compare production table definitions and indexes with the source schema and migration history. Pay special attention to:

- `send_queue`
- `events`
- `event_inbox`
- `brain_callback_outbox`
- `campaigns`
- `contacts`
- `suppressions`
- `promotion_sends`
- `nodes`
- `sending_domains`
- `routing_rules`

Any application behavior that depends only on an unenforced convention should be considered for a database constraint.

## 17. Storage and transaction layer

Primary review targets:

- `server/db.ts`
- `server/storage.ts`
- Direct `db.*` usage outside the storage layer
- Raw SQL

### Review

- Multi-step operations use transactions where partial completion is unsafe.
- Queue claims are atomic and concurrency-safe.
- Counters cannot be lost under concurrent updates.
- Deletes cannot leave orphan rows.
- Direct SQL stamps all required status and failure metadata.
- Queries are bounded and paginated.
- Dynamic SQL does not permit injection.
- Errors are surfaced rather than silently swallowed.
- Read-only environments cannot silently roll back expected writes.

Search:

```bash
rg -n "sql`|execute\\(|transaction\\(|FOR UPDATE|SKIP LOCKED|UPDATE send_queue|DELETE FROM" server shared
rg -n "catch\\s*\\([^)]*\\)\\s*\\{\\s*\\}" server
rg -n "getAll|SELECT \\*" server
```

Trace every queue and campaign status mutation to its transaction and audit behavior.

## 18. Authentication, sessions, and authorization

### Review

- Global authentication middleware placement
- Public-route allowlist
- Admin password handling
- Session cookie security
- Session fixation and expiry
- CSRF exposure for state-changing routes
- Brute-force and rate limiting
- Brain API authentication
- API-key scopes and last-used tracking
- Authorization at object and brand boundaries
- Error responses that leak existence or sensitive details

Important: route handlers in `server/routes.ts` may appear unauthenticated when viewed alone because global middleware is registered in `server/index.ts`. Trace from application entry to route registration before filing an authentication finding.

Test at least:

- Anonymous admin API access
- Invalid and missing Brain credentials
- Expired session
- Cross-brand object access
- Secret-bearing node responses
- Unsubscribe behavior without exposing contact existence

## 19. API contracts and input validation

### Review

- Zod or equivalent validation at every untrusted boundary
- Body-size and batch-size limits
- Stable status-code contracts
- Pagination and maximum result sizes
- Idempotency behavior
- Correlation IDs
- Error classification
- Logging redaction
- Backward compatibility

For Brain delivery, trace:

```text
POST /api/v1/deliver
POST /api/v1/deliver/batch
→ server/api/deliver-pipeline.ts
→ send_queue
```

The routes should map results to the frozen HTTP contract; per-item business logic belongs in the shared delivery pipeline.

Test malformed, oversized, duplicate, unauthorized, inconsistent, missing-contact, non-sendable-campaign, and scheduled payloads.

## 20. Queue, worker, scheduler, and shutdown behavior

Primary targets include:

- `brain-queue-worker`
- `auto-sender`
- `campaign-scheduler`
- `event-inbox-processor`
- `callback-outbox-worker`
- `queue-expiry-sweeper`
- warmup and weekly schedulers

### Review

- Atomic claiming with no duplicate ownership
- Bounded batch size and concurrency
- Fairness across campaigns, providers, and recipient ISPs
- Retry classification and maximum age
- Backoff with jitter where appropriate
- Poison-message handling
- Dead-letter visibility
- Heartbeat accuracy
- Timer cleanup
- Graceful drain
- Restart recovery
- Exactly-once effects where possible; idempotent effects otherwise
- No process exit from worker code

Trace representative transitions:

```text
queued → processing → sent
queued → processing → failed
queued → deferred → queued
provider event → event_inbox → event/counter/suppression update
callback pending → processing → sent/failed
```

Verify that a crash between every pair of durable writes can be recovered without duplicate sending or lost state.

## 21. Campaign and recipient eligibility

### Review

- Campaign state machine
- List and segment expansion
- Active-only versus approved inactive inclusion
- Global and brand suppression
- Bounce, complaint, invalid, and unsubscribe status
- Marketing status
- Promotion Shield
- Frequency caps
- Scheduling windows and timezone handling
- Resume behavior
- Total-recipient and completion counters

Eligibility must be enforced server-side at intake, queueing, claim, and dispatch boundaries as appropriate. A UI switch is not a security or compliance control.

Never use immediate-send endpoints to re-send an already queued list campaign during testing.

## 22. Routing, capacity, circuit breakers, and warmup

### Review

- Campaign node/domain pools
- Database routing-rule precedence
- Provider and ISP restrictions
- Capacity calculations
- Daily and hard limits
- Engagement and ROI weighting
- Domain quarantine and auto-detach
- Circuit-breaker trip and recovery
- Warmup progression and caps
- Cache invalidation
- Behavior when every route is exhausted

Required failure scenarios:

- One provider unavailable
- One domain quarantined
- Routing rule leaves one candidate
- Routing rule leaves no candidates
- All providers at limit
- Circuit breaker trips during dispatch
- Process restarts during cooldown
- Stale cached weights
- Outlook/Gmail-specific restrictions

The safe result of exhausted capacity is bounded deferral or an explicit classified failure—not silent loss or bypass of restrictions.

## 23. Provider implementations

Audit SES, Mailgun, SendGrid, and SMTP separately.

### Review

- Credential use and redaction
- Request timeouts
- Retry ownership
- Provider error normalization
- Message ID persistence
- TLS validation
- SMTP HELO and bind behavior
- DKIM signing
- Open/click tracking ownership
- List-Unsubscribe and RFC 8058 headers
- Provider-specific rate limits
- Partial acceptance behavior
- Duplicate request risk

Do not assume all providers expose equivalent semantics. Document the point at which each provider considers a message accepted and how later failure is reported.

## 24. Provider webhooks and event integrity

Primary routes:

```text
/api/webhooks/ses
/api/webhooks/mailgun
/api/webhooks/sendgrid
```

### Review

- Signature or certificate verification
- Replay protection
- Timestamp tolerance
- Body parsing before signature verification
- Stable event identity
- Deduplication under concurrency
- Out-of-order events
- Unknown event types
- Bounce/complaint suppression
- Queue status transition legality
- Event/campaign counter atomicity
- Durable inbox retry and dead rows
- Webhook health monitoring

Use fixtures locally. Do not replay real production events into production during an audit.

Reconcile a bounded production window:

- Provider events received
- `event_inbox` states
- `events` rows
- `send_queue` terminal states
- Campaign aggregate counters
- Suppression changes

Any unexplained difference must become a finding or a documented metric-semantic distinction.

## 25. Brain integration and callbacks

### Inbound review

- Brain API authentication
- Single and batch contract parity
- Correlation IDs
- Payload consistency validation
- Contact resolution/upsert behavior
- Duplicate delivery behavior
- Priority and scheduling
- Stored Brain payload sensitivity
- Intake backpressure

### Outbound review

- Callback URL pinning
- Callback authentication
- Outbox durability
- Retry/permanent-error classification
- Maximum attempts and dead-row visibility
- Health and problem reporting
- Behavior during Brain downtime or credential rotation

Test the complete loop locally:

```text
Brain request
→ accepted queue row
→ worker claim
→ synthetic provider result
→ callback outbox
→ Brain callback response
```

Distinguish confirmed MailForge behavior from assumptions about Brain internals, which live in a separate application.

## 26. Tracking, analytics, and reporting

### Review

- Human versus machine versus bot open classification
- Timing-based scanner detection
- Click deduplication
- Attribution to campaign, contact, node, domain, provider, and brand
- Delivery-rate denominator
- Failure taxonomy
- Time-window boundaries
- Timezone handling
- Counter reconciliation
- Backfill labeling
- Data recovered after outages
- Privacy retention

For every dashboard metric, document:

- Source table
- Numerator
- Denominator
- Exclusions
- Deduplication key
- Time field
- Timezone
- Backfill behavior

Campaign aggregate counters must be reconcilable to queue and event records. Stale counters should never silently replace source-of-truth records.

## 27. Frontend and admin workflows

Primary scope:

- `client/src/`
- API query/mutation hooks
- Authentication flow
- Campaign creation/edit/send
- Contacts and imports
- Nodes, domains, routing, suppression, reports, and health views

### Review

- UI cannot create invalid server state.
- Dangerous actions require clear confirmation.
- Server errors are visible and actionable.
- Loading, empty, partial, and stale states are handled.
- Secret fields are write-only.
- Forms do not repopulate sanitized credentials.
- List/segment choices persist correctly.
- Recipient estimates match server eligibility.
- Accessibility: keyboard operation, labels, focus, contrast, error association.
- Responsive behavior on supported viewport sizes.
- Cached queries invalidate after mutations.
- No local-only or hardcoded production URL.

Use browser automation only for high-value workflows that cannot be verified cheaply. Authentication, campaign creation, and send confirmation deserve one focused end-to-end pass when materially changed.

---

# Part IV — Cross-cutting audit tracks

## 28. Security threat review

Assess:

- Internet-facing admin access
- Credential compromise
- Session theft
- Brain credential spoofing
- Webhook forgery and replay
- Arbitrary callback SSRF
- SQL injection
- Stored and reflected XSS in email/admin content
- CSV injection and malicious uploads
- Unauthorized send
- Mass unsubscribe
- Suppression bypass
- Secret exposure in logs or responses
- Cross-brand data access
- Denial of service through batch endpoints
- Disk exhaustion
- Dependency supply-chain compromise

For a formal exercise, produce or update `threat_model.md` using the project threat-modeling procedure.

## 29. Reliability and failure-mode review

For each external dependency, answer:

- What happens when it times out?
- Who retries?
- Is the retry idempotent?
- Is there a maximum age or attempt count?
- Is failure visible?
- Does health become degraded?
- Can operators pause or drain the flow?
- Can state be replayed safely?

Dependencies include:

- PostgreSQL
- Brain
- SES
- Mailgun
- SendGrid
- SMTP/Postfix
- DNS
- nginx
- OVH host storage
- Gmail OAuth test account

## 30. Performance and scalability

Measure or estimate:

- Deliver intake requests/second
- Queue claim throughput
- Provider concurrency
- Database pool saturation
- Slowest queries
- Table and index growth
- Webhook burst handling
- Callback backlog recovery
- Contact-list expansion memory
- Frontend bundle size
- Process memory and event-loop lag

Review all loops and queries for explicit bounds. At current data volume, an unbounded contact or event load is a production defect even if it passes small local fixtures.

## 31. Observability

Verify:

- Structured logs
- PII and secret redaction
- Correlation across Brain request, queue item, provider message, webhook, event, and callback
- Worker heartbeat
- Queue age and depth
- Event inbox depth/dead rows
- Callback outbox depth/failure ratio
- Webhook verification failures
- Provider/node/domain health
- Disk and inode thresholds
- PostgreSQL availability and storage
- Certificate expiry
- Alert destination and receipt
- Runbook links in alerts

An alert is not complete until receipt and escalation have been tested.

## 32. Backup, restore, and disaster recovery

Document and test:

- PostgreSQL backup creation
- Off-host backup storage
- Encryption and access
- Retention
- Restore to an isolated environment
- Recovery point objective
- Recovery time objective
- PM2 process snapshot restoration
- nginx and Postfix configuration recovery
- Environment key-name inventory
- DNS/provider configuration inventory

A backup that has never been restored is unverified.

Simulate:

- Full disk
- PostgreSQL unavailable
- MailForge process missing
- PM2 dump incomplete
- Host reboot
- Brain unavailable
- One provider unavailable
- Compromised API credential

## 33. Documentation and operator usability

Verify that documentation:

- Matches current commands and paths
- Does not contain secrets
- Distinguishes port 5000 MailForge from port 5001 Brain
- Includes rollback and abort criteria
- Identifies source-of-truth schema and contracts
- Explains feature-flag defaults
- Lists production-only checks
- Names an owner for manual operations
- Does not rely on conversation history

---

# Part V — Upgrade and improvement review

## 34. Dependency upgrade worksheet

For every proposed upgrade, record:

| Field | Required information |
| --- | --- |
| Component | Package, runtime, OS, database, provider API, or tool |
| Current version | Exact installed/runtime version |
| Target version | Exact proposed version |
| Reason | Security, support, defect, performance, or feature |
| Breaking changes | Relevant changelog items |
| Data migration | Required schema/data transformation |
| Contract impact | APIs, webhooks, TLS, email formatting, or provider semantics |
| Build impact | ESM/CJS, bundling, frontend, PM2 |
| Runtime impact | CPU, memory, startup, concurrency |
| Test plan | Specific automated and active checks |
| Rollback | Exact artifact/config/database recovery |
| Owner | Responsible person |

Do not combine a major dependency upgrade with unrelated queue, schema, provider-routing, or campaign behavior changes. Isolate changes so failures are attributable.

## 35. Architecture improvement questions

Evaluate, but do not automatically implement:

- Should high-growth tables be partitioned?
- Should retention/archive jobs be added or tightened?
- Should database constraints replace application-only rules?
- Should `server/routes.ts` be decomposed by stable API domain?
- Should the canonical regression list become a generated validation command?
- Should the Deep Audit discover files rather than use a fixed list?
- Should audit output be written directly to a sanitized repository report?
- Should callback and webhook health be shown in the admin UI?
- Should production alerts route to a real on-call channel?
- Should campaign counters be reconciled automatically?
- Should Brain and MailForge contracts have shared versioned schemas?
- Should provider integrations have contract-test fixtures?
- Should disk capacity be increased before adding retention complexity?

Each proposal needs measured benefit, migration risk, operational cost, and rollback—not just aesthetic preference.

---

# Part VI — Findings and decision process

## 36. Finding template

Use this template for every accepted finding:

```markdown
## MF-YYYY-NNN — Short title

- Severity:
- Category:
- Confidence:
- Audit layer:
- Affected assets:
- Evidence:
- Preconditions:
- Failure scenario:
- Blast radius:
- Existing controls:
- Recommended remediation:
- Regression test:
- Production verification:
- Owner:
- Target date:
- Status:
- Residual risk:
```

## 37. Risk scoring

Base score:

```text
impact (1–5) × likelihood (1–5) × detectability (1–4)
```

Detectability is higher when the failure is harder to detect.

Apply a `1.5×` exposure multiplier for:

- Internet-facing authentication or secret issues
- Irreversible data loss
- Compliance/suppression failure

Priority bands:

| Priority | Score | Required response |
| --- | ---: | --- |
| P0 | 40+ | Stop deploy; contain immediately |
| P1 | 25–39 | Fix before production |
| P2 | 12–24 | Scheduled remediation with compensating control |
| P3 | Below 12 | Backlog and monitor |

Automatic P0 overrides:

- Confirmed live-secret exposure
- Unauthorized bulk sending
- Suppression or unsubscribe bypass
- Duplicate bulk sends
- Irrecoverable database loss
- Broken or nonexistent restore path during active risk
- Unverifiable production state after deployment

Severity should describe impact; confidence should describe evidence quality. Never lower severity merely because confidence is low.

## 38. False-positive disposition

For every rejected scanner or LLM finding, record:

- Original claim
- Why it appeared plausible
- Contradicting code/runtime evidence
- Existing guard or regression test
- Whether documentation should be improved to prevent recurrence

Common MailForge false-positive classes:

- Route appears unauthenticated when global middleware protects it.
- Atomic PostgreSQL arithmetic is described as a lost-update race.
- A symbol is defined outside an LLM bundle.
- Intentional nginx routes to Brain are described as wrong-port errors.
- Sanitized write-only credential fields are described as missing data.

## 39. Audit completion gates

An audit is complete only when:

- Scope and revision are fixed and recorded.
- Typecheck and build results are documented.
- Canonical regression suites are accounted for.
- The discovered test inventory is reconciled with the canonical gate.
- LLM/scanner findings are independently verified or rejected.
- Every bottom-to-top layer has evidence and a disposition.
- Production checks remain within the approved mode.
- P0/P1 findings have owners and block deployment.
- P2/P3 findings have priorities and review dates.
- Upgrade proposals include rollback and verification.
- Backup and restore confidence is explicitly stated.
- The final report contains no secrets or unnecessary PII.

## 40. Final report structure

```markdown
# MailForge Full Audit — YYYY-MM-DD

## Executive summary
## Scope, mode, revision, and exclusions
## Architecture and trust boundaries
## Automated baseline results
## P0 findings
## P1 findings
## P2 findings
## P3 findings
## Rejected false positives
## Data-integrity reconciliation
## Security assessment
## Reliability and disaster recovery
## Performance and capacity
## Observability and alerts
## Dependency upgrades
## Architecture improvements
## Deployment decision
## Remediation plan
## Evidence index
```

The deployment decision must be one of:

- **APPROVED**
- **APPROVED WITH DOCUMENTED CONDITIONS**
- **BLOCKED**

Do not use an ambiguous conclusion such as “mostly safe.”

---

# Quick execution checklist

## Repository baseline

- [ ] Record revision, scope, mode, and exclusions
- [ ] Inventory files and tests
- [ ] Review historical operational context
- [ ] Run `npm ls --depth=0`
- [ ] Run `npm outdated`
- [ ] Run `npm run check`
- [ ] Run `npm run build`
- [ ] Run canonical regression gate
- [ ] Reconcile all discovered test scripts
- [ ] Run and validate Deep Audit findings
- [ ] Run formal security scans when in scope

## Bottom-to-top review

- [ ] Host disk, inodes, logs, and capacity
- [ ] OS, services, PM2, watchdog, and single-instance guarantees
- [ ] Network, nginx, TLS, DNS, and Postfix
- [ ] Secrets, configuration, and feature flags
- [ ] PostgreSQL health, backup, and restore
- [ ] Schema, migrations, constraints, and indexes
- [ ] Storage, transactions, and raw SQL
- [ ] Authentication, sessions, and authorization
- [ ] API contracts and validation
- [ ] Queues, workers, retries, heartbeats, and shutdown
- [ ] Campaign states and recipient eligibility
- [ ] Routing, capacity, breakers, and warmup
- [ ] SES, Mailgun, SendGrid, and SMTP
- [ ] Webhook authenticity, deduplication, and event integrity
- [ ] Brain intake, callbacks, and health reporting
- [ ] Tracking, analytics, counters, and attribution
- [ ] Frontend administrative workflows

## Cross-cutting review

- [ ] Threat model
- [ ] Failure-mode analysis
- [ ] Performance and scalability
- [ ] Observability and alert delivery
- [ ] Disaster recovery exercise
- [ ] Documentation accuracy
- [ ] Dependency upgrade worksheet
- [ ] Architecture improvement proposals

## Closeout

- [ ] Verify every accepted finding
- [ ] Document rejected false positives
- [ ] Score and prioritize findings
- [ ] Assign owners and target dates
- [ ] State deployment decision
- [ ] Sanitize evidence
- [ ] Save final report under `audit-deliverables/`

---

# Recommended audit cadence

| Audit | Cadence |
| --- | --- |
| Typecheck, build, canonical regressions | Every deploy |
| Dependency and static security scans | Every dependency change and at least weekly |
| Production data sanity and queue reconciliation | Daily |
| Disk, inode, certificate, callback, webhook, and worker health | Continuous monitoring |
| Provider/DNS alignment | Before deploy and after infrastructure changes |
| Full bottom-to-top audit | Quarterly and after a major incident |
| Backup restore exercise | Monthly or at minimum quarterly |
| Secret rotation review | Quarterly and after suspected exposure |
| Threat-model review | After major architecture or trust-boundary changes |
| Controlled provider delivery canary | After provider/routing changes |

This cadence does not replace incident-driven audits. Any duplicate send, suppression failure, credential exposure, unexplained event loss, prolonged outage, or restoration failure should trigger a focused audit immediately.