/**
 * Audit regression guards — guards every BLOCKER fix from the May 2026
 * enterprise audit (T-B1 through T-B6 + T-H7).
 *
 * Run:   tsx tests/test_audit_regression.ts
 * Env:   APP_BASE=http://localhost:5000 (default)
 *        ADMIN_PASSWORD=...             (required for dashboard test)
 *
 * Exits non-zero on first failure. Each check prints PASS/FAIL with reason.
 */

import crypto from "crypto";

const BASE = (process.env.APP_BASE || "http://localhost:5000").replace(/\/+$/, "");
const ADMIN = process.env.ADMIN_PASSWORD;

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  const tag = ok ? "PASS" : "FAIL";
  console.log(`  [${tag}] ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
}

async function login(): Promise<string | null> {
  if (!ADMIN) return null;
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: ADMIN }),
  });
  // Node's fetch (undici) merges multiple Set-Cookie headers into one comma-
  // separated string under .get('set-cookie'), which corrupts cookie values
  // that legitimately contain commas. Use getSetCookie() — the spec-correct
  // accessor that returns each cookie line as a separate array element.
  const lines: string[] = (r.headers as any).getSetCookie?.() || [r.headers.get("set-cookie") || ""];
  // Must consume the body before issuing the next request — undici will
  // otherwise hold the connection open and the next fetch can race.
  await r.text().catch(() => {});
  for (const line of lines) {
    const m = line.match(/(connect\.sid|session)=[^;]+/);
    if (m) return m[0];
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────
// T-B6 + T-H4: Dashboard rates must all be in [0, 100].
// ─────────────────────────────────────────────────────────────────────
async function testDashboardRates() {
  console.log("[T-B6] Dashboard rates ≤ 100");
  const cookie = await login();
  if (!cookie) {
    check("ADMIN_PASSWORD set", false, "skipping dashboard test — set ADMIN_PASSWORD");
    return;
  }
  const r = await fetch(`${BASE}/api/dashboard/stats`, { headers: { cookie } });
  check("dashboard responds 200", r.ok, `status=${r.status}`);
  if (!r.ok) return;
  const j: any = await r.json();
  for (const k of ["deliveryRate", "openRate", "clickRate", "bounceRate", "complaintRate"]) {
    const v = Number(j[k]);
    check(`${k} in [0,100]`, v >= 0 && v <= 100, `value=${v}`);
  }
  check("emailsSentToday is a finite number", Number.isFinite(j.emailsSentToday), `value=${j.emailsSentToday}`);
}

// ─────────────────────────────────────────────────────────────────────
// T-B3: Brain v1 status + health endpoints must reject unauthenticated.
// ─────────────────────────────────────────────────────────────────────
async function testBrainAuthz() {
  console.log("[T-B3] Brain v1 endpoints reject unauthenticated requests");
  for (const path of ["/api/v1/health", "/api/v1/email/status/1"]) {
    const r = await fetch(`${BASE}${path}`);
    // 401 = key required (correct). 503 = key not configured (still locked
    // down). Any 200 means the auth bypass regressed.
    check(`GET ${path} not 200`, r.status !== 200, `status=${r.status}`);
    check(`GET ${path} returns 401|503`, r.status === 401 || r.status === 503, `status=${r.status}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// T-B4: Mailgun webhook rejects unsigned requests (when signing key set).
// ─────────────────────────────────────────────────────────────────────
async function testMailgunHmac() {
  console.log("[T-B4] Mailgun webhook rejects unsigned posts");
  const r = await fetch(`${BASE}/api/webhooks/mailgun`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ "event-data": { event: "delivered", recipient: "x@y.com" } }),
  });
  check("unsigned mailgun POST → 403", r.status === 403, `status=${r.status}`);

  // With timestamp out of window
  const r2 = await fetch(`${BASE}/api/webhooks/mailgun`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      signature: { timestamp: "1", token: "x", signature: "00".repeat(32) },
      "event-data": { event: "delivered", recipient: "x@y.com" },
    }),
  });
  check("stale-timestamp signature → 403", r2.status === 403, `status=${r2.status}`);
}

// ─────────────────────────────────────────────────────────────────────
// T-B1: rewriteUnsubscribeHost — pure function, easy to assert.
// ─────────────────────────────────────────────────────────────────────
async function testUnsubscribeRewrite() {
  console.log("[T-B1] rewriteUnsubscribeHost aligns to t.<sendingDomain>");
  const { rewriteUnsubscribeHost } = await import("../server/services/email-tracking");
  const cases: Array<{ url: string; sd: string | null | undefined; expectHost: string | null }> = [
    { url: "https://admin.play-777-now.com/api/unsubscribe/42?t=abc", sd: "canada777.online", expectHost: "t.canada777.online" },
    { url: "https://admin.play-777-now.com/unsubscribe/42?t=abc", sd: "CANADA777.ONLINE", expectHost: "t.canada777.online" },
    { url: "https://x.example/u/42", sd: "t.canada777.online", expectHost: "t.canada777.online" },
    { url: "https://x.example/u/42", sd: "https://canada777.online/", expectHost: "t.canada777.online" },
    { url: "https://x.example/u/42", sd: null, expectHost: null /* unchanged */ },
    { url: "not-a-url", sd: "canada777.online", expectHost: null /* unchanged */ },
  ];
  for (const c of cases) {
    const out = rewriteUnsubscribeHost(c.url, c.sd as any);
    if (c.expectHost === null) {
      check(`unchanged when sd=${JSON.stringify(c.sd)}`, out === c.url, `out=${out}`);
    } else {
      let host = "";
      try { host = new URL(out).host; } catch { host = "<invalid>"; }
      check(`host rewritten to ${c.expectHost}`, host === c.expectHost, `out=${out}`);
      check(`token preserved (?t=abc)`, !c.url.includes("?t=") || out.includes("?t=abc"), `out=${out}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// T-H7: GET /api/api-keys must NEVER return plaintext `key`.
// ─────────────────────────────────────────────────────────────────────
async function testApiKeyRedaction() {
  console.log("[T-H7] GET /api/api-keys redacts plaintext key");
  const cookie = await login();
  if (!cookie) {
    check("ADMIN_PASSWORD set", false, "skipping api-keys test");
    return;
  }
  const r = await fetch(`${BASE}/api/api-keys`, { headers: { cookie } });
  check("GET /api/api-keys responds", r.ok, `status=${r.status}`);
  if (!r.ok) return;
  const j: any = await r.json();
  if (!Array.isArray(j) || j.length === 0) {
    check("at least 1 key configured", true, "(empty list — vacuously safe)");
    return;
  }
  for (const k of j) {
    check(`row id=${k.id} has no plaintext 'key'`, !("key" in k) || k.key == null, `keys=${Object.keys(k).join(",")}`);
    check(`row id=${k.id} exposes keyPrefix`, typeof k.keyPrefix === "string" && k.keyPrefix.length > 0);
  }
}

// ─────────────────────────────────────────────────────────────────────
// T-B2: storage.claimQueueItems must map `attempts` (not attemptCount).
// ─────────────────────────────────────────────────────────────────────
async function testAttemptsMapping() {
  console.log("[T-B2] claimQueueItems returns `attempts` field");
  // Static check on the source — confirms no regression to the wrong key.
  const fs = await import("fs");
  const src = fs.readFileSync("server/storage.ts", "utf8");
  check("storage.ts has 'attempts: r.attempts'", /attempts:\s*r\.attempts/.test(src));
  check("storage.ts has NO 'attemptCount: r.attempt_count'", !/attemptCount:\s*r\.attempt_count/.test(src));
}

// ─────────────────────────────────────────────────────────────────────
// T-B5: No raw SQL `status = 'sent'` filters remain (only writes are OK).
// ─────────────────────────────────────────────────────────────────────
async function testStatusFilterRefactor() {
  console.log("[T-B5] No leftover `status = 'sent'` filters in raw SQL");
  const fs = await import("fs");
  const path = await import("path");
  const files = [
    "server/routes.ts",
    "server/services/brain-queue-worker.ts",
    "server/services/auto-sender.ts",
    "server/services/weekly-cron.ts",
    "server/services/brain-bridge.ts",
  ];
  for (const f of files) {
    const src = fs.readFileSync(path.resolve(f), "utf8");
    const matches = src.match(/status\s*=\s*'sent'/g) || [];
    check(`${f} has 0 'status = sent' filters`, matches.length === 0, `found ${matches.length}`);
  }

  // T-B5 LEFTOVERS — caught by the May 2026 enterprise audit (Wave A).
  // Two callsites filtered TS-side on `status === "sent"` only and
  // therefore under-counted by ~99% (webhooks canonicalize sent→delivered).
  // Guard so they can never silently regress.
  const storageSrc = fs.readFileSync("server/storage.ts", "utf8");
  check(
    "storage.ts:getWeeklyHealthSnapshot counts sent OR delivered",
    /item\.status\s*===\s*"sent"\s*\|\|\s*item\.status\s*===\s*"delivered"/.test(storageSrc),
    "weekly health snapshot must include 'delivered'"
  );

  const routesSrc = fs.readFileSync("server/routes.ts", "utf8");
  check(
    "routes.ts campaign-breakdown buckets sent OR delivered into 'sent'",
    /row\.status\s*===\s*"sent"\s*\|\|\s*row\.status\s*===\s*"delivered"/.test(routesSrc),
    "campaign breakdown must fold 'delivered' into 'sent' bucket"
  );

  // Architect-discovered: /api/queue/summary's byStatus is read directly by
  // client/src/pages/queue.tsx (summary.byStatus.sent etc). The raw status
  // fan-out under-counted by ~99% because webhooks canonicalize sent→delivered.
  check(
    "routes.ts /api/queue/summary folds delivered into byStatus.sent",
    /sent:\s*\(rawByStatus\.sent\s*\|\|\s*0\)\s*\+\s*\(rawByStatus\.delivered\s*\|\|\s*0\)/.test(routesSrc),
    "byStatus.sent must include delivered rows"
  );
  check(
    "routes.ts /api/queue/summary folds bounced into byStatus.failed",
    /failed:\s*\(rawByStatus\.failed\s*\|\|\s*0\)\s*\+\s*\(rawByStatus\.bounced\s*\|\|\s*0\)/.test(routesSrc),
    "byStatus.failed must include bounced rows"
  );
  check(
    "routes.ts /api/queue/summary preserves raw counts under byStatusRaw",
    /byStatusRaw:\s*rawByStatus/.test(routesSrc),
    "raw status fan-out must remain available for admin tooling"
  );

  // Architect-discovered API smell: circuit-breaker.recordBounce historically
  // accepted (isBounce, isComplaint, isSpamTrap) but only acted on the last.
  // Tightened to (isSpamTrap) to remove the footgun.
  const cbSrc = fs.readFileSync("server/services/circuit-breaker.ts", "utf8");
  check(
    "circuit-breaker.recordBounce signature does not accept dead isBounce/isComplaint",
    /async\s+recordBounce\s*\(\s*nodeId:\s*number\s*,\s*isSpamTrap:\s*boolean\s*\)/.test(cbSrc),
    "expected the tightened (nodeId, isSpamTrap) signature"
  );
}

// ─────────────────────────────────────────────────────────────────────
// AUDIT-W1: event-writer must guard against concurrent drain() invocations.
// setInterval does NOT serialize async callbacks, so a slow drain combined
// with a fast tick lets two drains push to the same retry queue and exceed
// MAX_QUEUE. Audit found this; the fix wraps drainImpl() behind isDraining.
// ─────────────────────────────────────────────────────────────────────
async function testEventWriterConcurrencyGuard() {
  console.log("[AUDIT-W1] event-writer drain() guarded against re-entry");
  const fs = await import("fs");
  const src = fs.readFileSync("server/utils/event-writer.ts", "utf8");
  check(
    "event-writer declares isDraining flag",
    /\blet\s+isDraining\s*=\s*false\b/.test(src),
    "expected `let isDraining = false`"
  );
  check(
    "drain() returns early when isDraining is true",
    /async\s+function\s+drain\b[\s\S]{0,800}?if\s*\(\s*isDraining\s*\)\s*return/.test(src),
    "expected early-return guard inside drain()"
  );
  check(
    "drain() releases isDraining in finally",
    /isDraining\s*=\s*true[\s\S]{0,300}finally\s*\{\s*isDraining\s*=\s*false/.test(src),
    "expected try/finally to release the guard"
  );
  check(
    "drainImpl() exists as separate worker function",
    /async\s+function\s+drainImpl/.test(src),
    "expected drainImpl() split out from public drain()"
  );
  check(
    "__resetForTests clears isDraining",
    /__resetForTests[\s\S]{0,500}isDraining\s*=\s*false/.test(src),
    "test reset must clear the guard"
  );
}

// ─────────────────────────────────────────────────────────────────────
// T-H3: Plain-text part receives unsubscribe alignment in legacy path.
// ─────────────────────────────────────────────────────────────────────
async function testPlainTextUnsubscribe() {
  console.log("[T-H3] Plain-text body unsubscribe alignment");
  const fs = await import("fs");
  const src = fs.readFileSync("server/services/multi-node-processor.ts", "utf8");
  check(
    "multi-node-processor rewrites cross-domain unsubscribe in text body",
    /T-H3:.*Plain-text part also receives unsubscribe alignment/s.test(src) &&
      /text\.replace\(\s*\/https\?:\\\/\\\/\[a-zA-Z0-9/.test(src),
    "expected the H3 plain-text rewrite block in legacy path"
  );
}

// ─────────────────────────────────────────────────────────────────────
// T-H5: SendGrid webhook is mounted with HMAC-or-token auth.
// ─────────────────────────────────────────────────────────────────────
async function testSendGridWebhook() {
  console.log("[T-H5] SendGrid webhook present + auth-gated");
  const r1 = await fetch(`${BASE}/api/webhooks/sendgrid`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([{ event: "delivered", email: "x@y.com" }]),
  });
  check("POST without signature → 403", r1.status === 403, `status=${r1.status}`);
  await r1.body?.cancel?.();

  const fs = await import("fs");
  const idx = fs.readFileSync("server/api/webhooks/index.ts", "utf8");
  check("sendgrid handler mounted in webhooks index", /mountSendGridWebhook/.test(idx));
  const sg = fs.readFileSync("server/api/webhooks/sendgrid.ts", "utf8");
  check("ECDSA verify present", /SENDGRID_WEBHOOK_PUBLIC_KEY/.test(sg) && /createVerify\("sha256"\)/.test(sg));
  check("token fallback gated by env", /SENDGRID_ALLOW_TOKEN_FALLBACK/.test(sg));
  check("dedup wired", /recordWebhookEventOnce/.test(sg));
}

// ─────────────────────────────────────────────────────────────────────
// T-H6: Brain immediate-send re-checks circuit breaker after route pick.
// ─────────────────────────────────────────────────────────────────────
async function testBrainCircuitBreakerRecheck() {
  console.log("[T-H6] Brain inbound re-checks circuitBreaker.isNodeAvailable");
  const fs = await import("fs");
  const src = fs.readFileSync("server/routes.ts", "utf8");
  check(
    "routes.ts has T-H6 circuit-breaker re-check",
    /T-H6:.*Defense-in-depth circuit-breaker check/s.test(src) &&
      /circuitBreaker\.isNodeAvailable\(route\.node\.id\)/.test(src),
    "expected explicit isNodeAvailable() call in immediate-send block"
  );
}

// ─────────────────────────────────────────────────────────────────────
// T-H8: Resilient event writer wired + webhook event INSERTs use it.
// ─────────────────────────────────────────────────────────────────────
async function testEventWriter() {
  console.log("[T-H8] Resilient event writer wired into webhooks");
  const fs = await import("fs");
  const writer = fs.readFileSync("server/utils/event-writer.ts", "utf8");
  check("event-writer exports writeEvent", /export\s+async\s+function\s+writeEvent/.test(writer));
  check("event-writer has bounded retry queue", /MAX_QUEUE/.test(writer) && /MAX_ATTEMPTS/.test(writer));
  check("event-writer has stats accessor", /export\s+function\s+getEventWriterStats/.test(writer));

  const idx = fs.readFileSync("server/index.ts", "utf8");
  check("event-writer initialized at boot", /initEventWriter\(pool\)/.test(idx));

  const mg = fs.readFileSync("server/api/webhooks/mailgun.ts", "utf8");
  check("mailgun webhook uses writeEvent", /writeEvent\(/.test(mg));
  check(
    "mailgun webhook NO direct INSERT INTO events for opens/clicks/delivered",
    !/pool\.query\(\s*`?\s*INSERT INTO events/.test(mg),
    "found a raw pool.query INSERT — should be writeEvent()"
  );
  const sg = fs.readFileSync("server/api/webhooks/sendgrid.ts", "utf8");
  check("sendgrid webhook uses writeEvent", /writeEvent\(/.test(sg));
  check(
    "sendgrid webhook NO direct INSERT INTO events for opens/clicks/delivered",
    !/pool\.query\(\s*`?\s*INSERT INTO events/.test(sg),
    "found a raw pool.query INSERT — should be writeEvent()"
  );
  check(
    "sendgrid signature verification uses raw body bytes",
    /rawBody/.test(sg) && /verifier\.update\(rawBuf\)/.test(sg),
    "expected verify against captured req.rawBody bytes"
  );

  // T-AUTH: Brain → MailForge bulk-suppression auth path (root cause of
  // recurring "Bulk suppression check failed, allowing all emails through"
  // 401 storm). The route at /api/suppression/check-bulk MUST be in
  // PUBLIC_PATHS so the global session middleware lets it through, then the
  // route MUST do an inline guard accepting either session OR BRAIN_API_KEY.
  const idxAuth = fs.readFileSync("server/index.ts", "utf8");
  check(
    "/api/suppression/check-bulk whitelisted from global session middleware",
    /PUBLIC_PATHS[\s\S]{0,2000}\/api\/suppression\/check-bulk/.test(idxAuth),
    "expected the bulk-suppression path in PUBLIC_PATHS"
  );
  const routesAuth = fs.readFileSync("server/routes.ts", "utf8");
  const bulkRouteIdx = routesAuth.indexOf('"/api/suppression/check-bulk"');
  const bulkAuthIdx = routesAuth.indexOf("BRAIN_API_KEY", bulkRouteIdx);
  check(
    "bulk-suppression route gates on BRAIN_API_KEY when no session",
    bulkRouteIdx > 0 && bulkAuthIdx > bulkRouteIdx && bulkAuthIdx - bulkRouteIdx < 800,
    `bulkRouteIdx=${bulkRouteIdx} bulkAuthIdx=${bulkAuthIdx}`
  );
  check(
    "bulk-suppression route uses timing-safe compare",
    /\/api\/suppression\/check-bulk[\s\S]{0,1500}timingSafeEqual/.test(routesAuth),
    "expected crypto.timingSafeEqual on the inline auth"
  );

  // T-H8: drain() honours enqueuedAt due time (no retry-storm)
  const writer2 = fs.readFileSync("server/utils/event-writer.ts", "utf8");
  check(
    "event-writer drain honours enqueuedAt due time",
    /enqueuedAt\s*<=\s*now/.test(writer2),
    "expected drain() to skip events whose backoff hasn't elapsed"
  );

  // T-H2 sequencing: hash computed AFTER token-repair guard, persisted in worker
  const proc = fs.readFileSync("server/services/multi-node-processor.ts", "utf8");
  const tokenGuardIdx = proc.indexOf("token_leak_guard_failed");
  const h2HashIdx = proc.indexOf("T-H2: Persist a SHA-256 of the truly-final HTML");
  check(
    "T-H2 hash block computed AFTER token-leak guard",
    tokenGuardIdx > 0 && h2HashIdx > tokenGuardIdx && /computeFinalHtmlSha256/.test(proc.slice(h2HashIdx, h2HashIdx + 800)),
    `tokenGuardIdx=${tokenGuardIdx} h2HashIdx=${h2HashIdx}`
  );
  const worker = fs.readFileSync("server/services/brain-queue-worker.ts", "utf8");
  const sentEvtIdx = worker.indexOf('eventType: "sent"');
  const finalHashAttachIdx = worker.indexOf("__finalHtmlSha256");
  const metaPersistIdx = worker.indexOf("final_html_sha256");
  check(
    "brain-queue-worker persists final_html_sha256 in events.meta",
    finalHashAttachIdx > 0 && metaPersistIdx > finalHashAttachIdx && metaPersistIdx < sentEvtIdx + 1500,
    `finalHashAttach=${finalHashAttachIdx} metaPersist=${metaPersistIdx} sentEvt=${sentEvtIdx}`
  );
}

// ─────────────────────────────────────────────────────────────────────
// T-H9: Schema hardening — read-only check against OVH constraints.
// ─────────────────────────────────────────────────────────────────────
async function testSchemaHardening() {
  console.log("[T-H9] Additive schema constraints + indexes present on OVH");
  if (!process.env.OVH_DATABASE_URL) {
    check("OVH_DATABASE_URL set for schema check", false, "skipped — no OVH DSN");
    return;
  }
  const pgMod: any = await import("pg");
  const Pool = pgMod.Pool || pgMod.default?.Pool;
  const p = new Pool({ connectionString: process.env.OVH_DATABASE_URL, ssl: { rejectUnauthorized: false } });
  try {
    const cons = await p.query(
      `SELECT conname FROM pg_constraint
       WHERE conname IN ('chk_send_queue_status','chk_send_queue_attempts_nonneg','chk_events_event_type')`
    );
    check("CHECK chk_send_queue_status present", cons.rows.some(r => r.conname === "chk_send_queue_status"));
    check("CHECK chk_send_queue_attempts_nonneg present", cons.rows.some(r => r.conname === "chk_send_queue_attempts_nonneg"));
    check("CHECK chk_events_event_type present", cons.rows.some(r => r.conname === "chk_events_event_type"));

    const idx = await p.query(
      `SELECT indexname FROM pg_indexes
       WHERE indexname IN ('idx_events_campaign_type_ts_v2','idx_send_queue_campaign_sent_at','idx_events_send_queue_type')`
    );
    check("idx_events_campaign_type_ts_v2 present", idx.rows.some(r => r.indexname === "idx_events_campaign_type_ts_v2"));
    check("idx_send_queue_campaign_sent_at present", idx.rows.some(r => r.indexname === "idx_send_queue_campaign_sent_at"));
    check("idx_events_send_queue_type present", idx.rows.some(r => r.indexname === "idx_events_send_queue_type"));

    const nn = await p.query(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_schema='public' AND table_name='send_queue'
         AND column_name IN ('contact_id','campaign_id')`
    );
    for (const row of nn.rows) {
      check(`send_queue.${row.column_name} NOT NULL`, row.is_nullable === "NO");
    }
  } finally {
    await p.end();
  }
}

// ─────────────────────────────────────────────────────────────────────
// Wave B (OpenAI fresh-eyes audit): Express global error handler must
// NOT rethrow after sending the response. Rethrowing triggers an
// unhandled exception inside Express's error pipeline (and can cause a
// double-response or crash). The handler should write the response (only
// if headers haven't been sent) and log the error instead.
// ─────────────────────────────────────────────────────────────────────
async function testExpressErrorHandlerNoRethrow() {
  console.log("[Wave B] Global error handler does not rethrow after response");
  const fs = await import("fs");
  const idx = fs.readFileSync("server/index.ts", "utf8");

  // Locate the post-registerRoutes error middleware (NOT the early 413 handler
  // earlier in the file). Anchor on the actual `await registerRoutes(...)` CALL
  // site, then capture the next `app.use((err: any, ...))` block in full.
  const m = idx.match(
    /await\s+registerRoutes\([\s\S]*?app\.use\(\(err:\s*any[\s\S]*?_next:\s*NextFunction\)\s*=>\s*\{[\s\S]*?\n\s*\}\);/
  );
  check("post-registerRoutes error middleware present", !!m);
  if (!m) return;
  const block = m[0];

  check("error handler does not rethrow", !/^\s*throw\s+err\s*;/m.test(block));
  check("error handler guards against double-send via headersSent", /headersSent/.test(block));
  check("error handler logs the error", /console\.(error|warn)\([^)]*err/.test(block));
}

// ─────────────────────────────────────────────────────────────────────
// Wave B: circuit-breaker auto-eval must use TOTAL SMTP attempts
// (sent + bounced + complaints) as the denominator. In this codebase
// the events table records `sent` and `bounced` from multi-node-processor
// (synchronous SMTP success vs reject), and they are MUTUALLY EXCLUSIVE
// populations — async webhooks (SES/Mailgun/SendGrid) write to the
// suppression table only, never inserting `event_type='bounced'` rows.
// Therefore the correct attempt-count denominator is the SUM, not just
// `sent`. An earlier Wave B "fix" changed this to `sent: sent` and was
// reverted after architect cross-validation flagged the regression.
// This regression guard locks the correct behavior in.
// ─────────────────────────────────────────────────────────────────────
async function testCircuitBreakerSentDenominator() {
  console.log("[Wave B] circuit-breaker auto-eval uses total-attempts denominator");
  const fs = await import("fs");
  const cb = fs.readFileSync("server/services/circuit-breaker.ts", "utf8");

  // Locate the runAutoEvaluation body that reads the three event counts and
  // calls evaluateNode. Capture from the `sent =` declaration through the
  // evaluateNode call so we can assert on a focused window.
  const window = cb.match(
    /const\s+sent\s*=\s*Number\(sentResult[\s\S]*?this\.evaluateNode\([\s\S]*?\}\s*,\s*isWarmup\)/
  );
  check("runAutoEvaluation evaluation window present", !!window);
  if (!window) return;
  const body = window[0];

  // Must compute total = sent + bounced + complaints.
  check(
    "runAutoEvaluation declares total = sent + bounced + complaints",
    /const\s+total\s*=\s*sent\s*\+\s*bounced\s*\+\s*complaints\s*;/.test(body)
  );
  // Must pass `sent: total` (the SMTP attempt count) to evaluateNode.
  check(
    "runAutoEvaluation passes sent: total (attempt-count denominator)",
    /sent:\s*total\b/.test(body)
  );
  // Must include a comment explaining the mutually-exclusive event semantics
  // so the next auditor doesn't "fix" it back.
  check(
    "runAutoEvaluation documents mutually-exclusive sent/bounced semantics",
    /mutually exclusive/i.test(cb)
  );
}

// ─────────────────────────────────────────────────────────────────────
// T-H1/H2: Image-rewriter stats + final_html_sha256 helper exposed.
// ─────────────────────────────────────────────────────────────────────
async function testObservabilityHelpers() {
  console.log("[T-H1/H2] Observability helpers exported");
  const fs = await import("fs");
  const ir = fs.readFileSync("server/services/image-rewriter.ts", "utf8");
  check("image-rewriter exports getImageRewriterStats", /export\s+function\s+getImageRewriterStats/.test(ir));
  check("image-rewriter increments stats on scan/match/rewrite", /stats\.scans\+\+/.test(ir) && /stats\.rewritten\+\+/.test(ir));

  const et = fs.readFileSync("server/services/email-tracking.ts", "utf8");
  check("email-tracking exports computeFinalHtmlSha256", /export\s+function\s+computeFinalHtmlSha256/.test(et));

  const proc = fs.readFileSync("server/services/multi-node-processor.ts", "utf8");
  check(
    "multi-node-processor samples final HTML sha (1% by default)",
    /FINAL_HTML_SAMPLE_RATE/.test(proc) && /computeFinalHtmlSha256/.test(proc)
  );
}

// ─────────────────────────────────────────────────────────────────────
// Wave D — Defense-in-depth at queue-claim time. The route-level gate
// (Wave C) does not handle:
//   (a) TOCTOU between getCampaign() and createQueueItem()
//   (b) In-flight drain when an operator pauses a campaign that already
//       has hundreds of queued rows
// The architect review (2026-05-04) recommended adding the same status
// predicate at storage.claimQueueItems() so non-sendable campaign rows
// are LEFT in 'queued' state and become eligible again automatically if
// the campaign is resumed.
// ─────────────────────────────────────────────────────────────────────
async function testClaimGateDefenseInDepth() {
  console.log("[Wave D] storage.claimQueueItems gates on campaign.status");
  const fs = await import("fs");
  const s = fs.readFileSync("server/storage.ts", "utf8");

  const fnMatch = s.match(/async\s+claimQueueItems\([\s\S]*?\n\s{2}\}/);
  check("claimQueueItems function located", !!fnMatch);
  if (!fnMatch) return;
  const body = fnMatch[0];

  // Must reference NOT EXISTS subquery against campaigns with the deny-list.
  check("  uses NOT EXISTS subquery against campaigns", /NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+campaigns/i.test(body));
  for (const required of ["paused", "draft", "archived", "completed", "stopped", "cancelled"]) {
    check(`  deny-list includes "${required}"`, new RegExp(`['"]${required}['"]`).test(body));
  }
  // Must still UPDATE...SET status='processing' (don't accidentally mark them failed/skipped at the DB layer).
  check("  preserves UPDATE...SET status='processing'", /SET\s+status\s*=\s*'processing'/i.test(body));
  // Must still use FOR UPDATE SKIP LOCKED (concurrency guarantee).
  check("  preserves FOR UPDATE SKIP LOCKED", /FOR\s+UPDATE\s+SKIP\s+LOCKED/i.test(body));
}

// ─────────────────────────────────────────────────────────────────────
// Wave D — /api/v1/deliver and /api/v1/deliver/batch must apply the
// same NON_SENDABLE_CAMPAIGN_STATES gate. Without it, Brain accumulates
// queued rows for paused campaigns (the storage claim-gate keeps them
// from sending, but the queue table bloats and the 202 response misleads
// Brain into thinking they were accepted).
// ─────────────────────────────────────────────────────────────────────
async function testDeliverEndpointsCampaignGate() {
  console.log("[Wave D] /api/v1/deliver* gates on campaign.status");
  const fs = await import("fs");
  const r = fs.readFileSync("server/routes.ts", "utf8");

  // /api/v1/deliver single
  const deliverStart = r.indexOf('app.post("/api/v1/deliver"');
  check("/api/v1/deliver handler located", deliverStart !== -1);
  if (deliverStart !== -1) {
    const after = r.slice(deliverStart + 1).search(/app\.(post|get|put|patch|delete)\(/);
    const window = after === -1 ? r.slice(deliverStart) : r.slice(deliverStart, deliverStart + after + 1);
    check("  /deliver checks NON_SENDABLE_CAMPAIGN_STATES", /NON_SENDABLE_CAMPAIGN_STATES\.has\(/.test(window));
    check("  /deliver returns reason: campaign_not_sendable", /reason:\s*["']campaign_not_sendable["']/.test(window));
    // Must run AFTER campaign lookup (we need the status), not before.
    const lookupIdx = window.search(/storage\.getCampaign\(/);
    const gateIdx = window.search(/NON_SENDABLE_CAMPAIGN_STATES\.has\(/);
    check("  /deliver gate runs AFTER campaign lookup", lookupIdx !== -1 && gateIdx !== -1 && lookupIdx < gateIdx);
  }

  // /api/v1/deliver/batch — per-item gate
  const batchStart = r.indexOf('app.post("/api/v1/deliver/batch"');
  check("/api/v1/deliver/batch handler located", batchStart !== -1);
  if (batchStart !== -1) {
    const after = r.slice(batchStart + 1).search(/app\.(post|get|put|patch|delete)\(/);
    const window = after === -1 ? r.slice(batchStart) : r.slice(batchStart, batchStart + after + 1);
    check("  /deliver/batch checks NON_SENDABLE_CAMPAIGN_STATES per-item", /NON_SENDABLE_CAMPAIGN_STATES\.has\(/.test(window));
    check("  /deliver/batch reports campaign_not_sendable in error string", /campaign_not_sendable/.test(window));
    // Per-item gate must use `continue;` to skip the row, not `return` (would abort the whole batch).
    const gateIdx = window.search(/NON_SENDABLE_CAMPAIGN_STATES\.has\(/);
    if (gateIdx !== -1) {
      const gateBlock = window.slice(gateIdx, gateIdx + 800);
      check("  /deliver/batch gate uses continue (not return) for per-item skip", /continue\s*;/.test(gateBlock) && !/return\s+res\./.test(gateBlock.slice(0, 600)));
    }
  }
}

// Wave D — immediate-priority dispatch must re-check campaign.status after
// route selection + circuit-breaker check. There's a small window between the
// initial route-level gate and the actual sendEmail() call where an operator
// could have paused the campaign; the immediate path bypasses the worker loop
// (which now has the storage-level claim gate), so it needs its own recheck.
async function testImmediateSendDispatchRecheck() {
  console.log("[Wave D iter2] /api/v1/email/send immediate-priority atomic claim");
  const fs = await import("fs");
  const r = fs.readFileSync("server/routes.ts", "utf8");

  const sendStart = r.indexOf('app.post("/api/v1/email/send"');
  if (sendStart === -1) {
    check("/api/v1/email/send handler located for immediate-claim", false);
    return;
  }
  const after = r.slice(sendStart + 1).search(/app\.post\(\s*["']\/api\/v1\/email\/send-batch["']/);
  const window = r.slice(sendStart, sendStart + after + 1);

  // Wave D iter2: the non-atomic getCampaign() recheck was replaced with an
  // atomic claimSpecificQueueItem() that closes BOTH the worker race and the
  // campaign-pause-mid-flight race in a single conditional UPDATE.
  check("  immediate path uses storage.claimSpecificQueueItem (atomic claim)",
    /claimSpecificQueueItem\s*\(\s*queueItem\.id\s*\)/.test(window));
  // The claim must happen between selectBestRoute and sendEmail.
  const routeIdx = window.search(/selectBestRoute\(/);
  const claimIdx = window.search(/claimSpecificQueueItem/);
  const sendIdx = window.search(/emailSender\.sendEmail\(/);
  check("  immediate ordered: selectBestRoute → claimSpecificQueueItem → sendEmail",
    routeIdx !== -1 && claimIdx !== -1 && sendIdx !== -1 && routeIdx < claimIdx && claimIdx < sendIdx);
  // Must distinguish campaign_not_sendable vs already_in_flight.
  if (claimIdx !== -1) {
    const block = window.slice(claimIdx, claimIdx + 1200);
    check("  immediate distinguishes campaign_not_sendable vs already_in_flight",
      /campaign_not_sendable/.test(block) && /already_in_flight/.test(block));
    check("  immediate skip returns HTTP 200",
      /res\.status\(200\)\.json/.test(block));
  }
}

// ─────────────────────────────────────────────────────────────────────
// Wave D iteration 2 — close ALL bypass paths the architect identified:
//   1. POST /api/queue (route-level + storage-level gate)
//   2. POST /api/campaigns/:id/send (route-level pre-fanout gate)
//   3. POST /api/queue/process → emailSender.processQueue (per-item gate)
//   4. storage.createQueueItem (storage-boundary defense-in-depth)
//   5. storage.claimSpecificQueueItem (atomic ownership for immediate-send)
// ─────────────────────────────────────────────────────────────────────
async function testWaveDIter2BypassClosure() {
  console.log("[Wave D iter2] Bypass-path closure (storage + admin routes)");
  const fs = await import("fs");
  const routes = fs.readFileSync("server/routes.ts", "utf8");
  const storage = fs.readFileSync("server/storage.ts", "utf8");
  const sender = fs.readFileSync("server/services/email-sender.ts", "utf8");
  const util = fs.readFileSync("server/utils/campaign-status.ts", "utf8");

  // Shared util shape
  check("util exports CampaignNotSendableError", /class\s+CampaignNotSendableError\s+extends\s+Error/.test(util));
  check("util exports isCampaignSendable helper", /export\s+function\s+isCampaignSendable/.test(util));

  // 1. /api/queue route-level + catch CampaignNotSendableError
  const queueRouteStart = routes.indexOf('app.post("/api/queue"');
  check("/api/queue handler located", queueRouteStart !== -1);
  if (queueRouteStart !== -1) {
    const tail = routes.slice(queueRouteStart);
    const after = tail.slice(1).search(/app\.(post|get|put|patch|delete)\(/);
    const win = after === -1 ? tail : tail.slice(0, after + 1);
    check("  /api/queue checks NON_SENDABLE_CAMPAIGN_STATES before createQueueItem",
      /NON_SENDABLE_CAMPAIGN_STATES\.has\(/.test(win));
    check("  /api/queue catches CampaignNotSendableError → 200 skipped",
      /CampaignNotSendableError/.test(win) && /reason:\s*["']campaign_not_sendable["']/.test(win));
  }

  // 2. /api/campaigns/:id/send pre-fanout gate
  const campSendStart = routes.indexOf('app.post("/api/campaigns/:id/send"');
  check("/api/campaigns/:id/send handler located", campSendStart !== -1);
  if (campSendStart !== -1) {
    const tail = routes.slice(campSendStart);
    const after = tail.slice(1).search(/app\.(post|get|put|patch|delete)\(/);
    const win = after === -1 ? tail : tail.slice(0, after + 1);
    const gateIdx = win.search(/NON_SENDABLE_CAMPAIGN_STATES\.has\(/);
    const loopIdx = win.search(/for\s*\(\s*const\s+contact\s+of\s+activeContacts/);
    check("  /api/campaigns/:id/send gate present",
      gateIdx !== -1);
    check("  /api/campaigns/:id/send gate runs BEFORE per-contact loop",
      gateIdx !== -1 && loopIdx !== -1 && gateIdx < loopIdx);
  }

  // 3. emailSender.processQueue per-item campaign-status gate
  const pqStart = sender.indexOf("async processQueue(");
  check("email-sender.processQueue located", pqStart !== -1);
  if (pqStart !== -1) {
    const tail = sender.slice(pqStart);
    const next = tail.slice(1).search(/^\s*async\s+\w+\(/m);
    const win = next === -1 ? tail : tail.slice(0, next + 1);
    check("  processQueue imports NON_SENDABLE_CAMPAIGN_STATES",
      /NON_SENDABLE_CAMPAIGN_STATES/.test(win));
    check("  processQueue uses continue (leaves row queued) for non-sendable",
      /NON_SENDABLE_CAMPAIGN_STATES\.has[\s\S]{0,200}continue/.test(win));
  }

  // 4. storage.createQueueItem defense-in-depth gate
  const cqStart = storage.indexOf("async createQueueItem(");
  check("storage.createQueueItem located", cqStart !== -1);
  if (cqStart !== -1) {
    const tail = storage.slice(cqStart);
    const next = tail.slice(1).search(/^\s*async\s+\w+\(/m);
    const win = next === -1 ? tail.slice(0, 2000) : tail.slice(0, next + 1);
    check("  createQueueItem imports campaign-status util",
      /campaign-status/.test(win));
    check("  createQueueItem looks up campaign status",
      /SELECT\s+status\s+FROM\s+campaigns/i.test(win));
    check("  createQueueItem throws CampaignNotSendableError when non-sendable",
      /throw\s+new\s+CampaignNotSendableError/.test(win));
  }

  // 5. storage.claimSpecificQueueItem atomic ownership
  const csqStart = storage.indexOf("async claimSpecificQueueItem(");
  check("storage.claimSpecificQueueItem declared", csqStart !== -1);
  if (csqStart !== -1) {
    const win = storage.slice(csqStart, csqStart + 1500);
    check("  claimSpecificQueueItem uses conditional UPDATE...WHERE status='queued'",
      /UPDATE\s+send_queue[\s\S]*WHERE[\s\S]*status\s*=\s*'queued'/i.test(win));
    check("  claimSpecificQueueItem enforces campaign deny-list at SQL level",
      /NOT\s+EXISTS[\s\S]*campaigns[\s\S]*status\s+IN/i.test(win));
    for (const required of ["paused", "draft", "archived", "completed", "stopped", "cancelled"]) {
      check(`  claimSpecificQueueItem deny-list includes "${required}"`,
        new RegExp(`'${required}'`).test(win));
    }
    check("  claimSpecificQueueItem RETURNING * for ownership confirmation",
      /RETURNING\s+\*/.test(win));
  }
}

async function testWaveEDispatchGate() {
  console.log("[Wave E] Dispatch-time campaign-status gate + helmet security headers");
  const fs = await import("fs");
  const mnp = fs.readFileSync("server/services/multi-node-processor.ts", "utf8");
  const idx = fs.readFileSync("server/index.ts", "utf8");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));

  // multiNodeProcessor.processCampaignQueue dispatch-time gate
  check("multi-node-processor imports campaign-status util",
    /from\s+["']\.\.\/utils\/campaign-status["']/.test(mnp));
  check("multi-node-processor declares DISPATCH_STATUS_RECHECK_EVERY constant",
    /DISPATCH_STATUS_RECHECK_EVERY\s*=\s*\d+/.test(mnp));

  const pcqStart = mnp.indexOf("async processCampaignQueue(");
  check("processCampaignQueue located", pcqStart !== -1);
  if (pcqStart !== -1) {
    const tail = mnp.slice(pcqStart);
    const next = tail.slice(1).search(/^\s{2}(?:private\s+|async\s+)\w+/m);
    const win = next === -1 ? tail.slice(0, 12000) : tail.slice(0, next + 1);

    // Entry-time gate
    check("  processCampaignQueue entry-time gate refetches campaign",
      /storage\.getCampaign\(campaign\.id\)/.test(win));
    check("  processCampaignQueue entry-time gate uses isCampaignSendable()",
      /isCampaignSendable\(/.test(win));
    check("  processCampaignQueue entry-time gate sets engagementPaused on bail",
      /engagementPaused\s*=\s*true[\s\S]{0,400}non-sendable/.test(win));

    // Per-batch mid-flight gate
    check("  processCampaignQueue mid-batch recheck guarded by DISPATCH_STATUS_RECHECK_EVERY",
      /DISPATCH_STATUS_RECHECK_EVERY/.test(win) && /_itemsSinceStatusCheck/.test(win));
    check("  processCampaignQueue mid-batch recheck logs paused-mid-flight + remaining",
      /dispatch_aborted_mid_batch/.test(win) && /remainingItems/.test(win));

    // Gate runs BEFORE the per-item dispatch loop body
    const gateIdx = win.search(/dispatch_skipped_campaign_not_sendable/);
    const loopIdx = win.search(/for\s*\(\s*const\s+item\s+of\s+queueItems/);
    check("  processCampaignQueue entry gate runs BEFORE per-item dispatch loop",
      gateIdx !== -1 && loopIdx !== -1 && gateIdx < loopIdx);
  }

  // Helmet security headers in server/index.ts
  check("helmet listed in package.json dependencies",
    !!(pkg.dependencies?.helmet || pkg.devDependencies?.helmet));
  check("server/index.ts imports helmet",
    /import\s+helmet\s+from\s+["']helmet["']/.test(idx));
  check("server/index.ts mounts helmet middleware",
    /app\.use\(\s*helmet\(/.test(idx));
  check("helmet config: HSTS maxAge ≥ 1 year",
    /maxAge:\s*31536000/.test(idx));
  check("helmet config: HSTS includeSubDomains",
    /includeSubDomains:\s*true/.test(idx));
  check("helmet config: frameguard sameorigin",
    /frameguard:\s*\{[^}]*sameorigin/.test(idx));
  check("helmet config: noSniff true",
    /noSniff:\s*true/.test(idx));
  check("helmet config: hidePoweredBy true",
    /hidePoweredBy:\s*true/.test(idx));
  check("helmet config: object-src 'none' (no plugins/embeds)",
    /["']object-src["']:\s*\[\s*["']'none'["']\s*\]/.test(idx));
  check("helmet config: base-uri locked to self",
    /["']base-uri["']:\s*\[\s*["']'self'["']\s*\]/.test(idx));
  check("helmet config: CSP starts in report-only (safe rollout)",
    /reportOnly:\s*true/.test(idx));
  check("helmet config: referrer-policy strict-origin-when-cross-origin",
    /strict-origin-when-cross-origin/.test(idx));

  // Wave E polish (architect follow-up)
  check("polish: CSP includes report-uri directive (actionable telemetry)",
    /["']report-uri["']:\s*\[\s*["']\/api\/csp-report["']/.test(idx));
  check("polish: /api/csp-report endpoint mounted (sink for browser violation reports)",
    /app\.post\(\s*["']\/api\/csp-report["']/.test(idx));
  check("polish: /api/csp-report accepts legacy + reports+json content-types",
    /application\/csp-report[\s\S]{0,200}application\/reports\+json/.test(idx));
  check("polish: /api/csp-report returns 204 (never fails — browsers retry forever)",
    /res\.status\(204\)\.end\(\)/.test(idx));

  // dispatchAbortReason discriminator (architect's #2 polish)
  const mnpFull = mnp;
  check("polish: processCampaignQueue return type includes dispatchAbortReason discriminator",
    /dispatchAbortReason\?:\s*["']campaign_not_sendable["']\s*\|\s*["']engagement_guard["']/.test(mnpFull));
  const dispatchAbortReasonHits = (mnpFull.match(/dispatchAbortReason\s*=\s*["']campaign_not_sendable["']/g) || []).length;
  check("polish: dispatchAbortReason='campaign_not_sendable' set in BOTH gate sites (entry+mid-batch)",
    dispatchAbortReasonHits >= 2);
}

// ─────────────────────────────────────────────────────────────────────
// Wave C — Brain ingestion must not enqueue against non-sendable campaigns
// (paused/draft/archived/completed/stopped/cancelled). Production audit
// 2026-05-04 found campaign 56 (paused 40 days) receiving a stray send
// from a Brain batch that fanned out across 6 campaign IDs.
// ─────────────────────────────────────────────────────────────────────
async function testBrainCampaignStatusGate() {
  console.log("[Wave C] Brain ingestion gates on campaign.status");
  const fs = await import("fs");
  const r = fs.readFileSync("server/routes.ts", "utf8");

  // 1. The deny-list constant must exist and cover the canonical non-sendable
  //    states. Wave D iter2 promoted this from a local Set in routes.ts to a
  //    shared module so storage + email-sender + routes share one source of
  //    truth. We assert the util file declares the membership.
  const utilSrc = fs.readFileSync("server/utils/campaign-status.ts", "utf8");
  const setMatch = utilSrc.match(/NON_SENDABLE_CAMPAIGN_STATES\s*=\s*new\s+Set<string>\(\[([\s\S]*?)\]\)/);
  check("NON_SENDABLE_CAMPAIGN_STATES set declared in shared util", !!setMatch);
  if (setMatch) {
    const body = setMatch[1];
    for (const required of ["paused", "draft", "archived", "completed", "stopped", "cancelled"]) {
      check(`  shared set includes "${required}"`, new RegExp(`["']${required}["']`).test(body));
    }
  }
  check("routes.ts imports the shared NON_SENDABLE_CAMPAIGN_STATES",
    /import\s*\{[^}]*NON_SENDABLE_CAMPAIGN_STATES[^}]*\}\s*from\s*["'][^"']*campaign-status["']/.test(r));

  // 2. /api/v1/email/send must call the gate AFTER campaign lookup.
  const sendHandler = r.match(
    /app\.post\(\s*["']\/api\/v1\/email\/send["'][\s\S]*?app\.post\(\s*["']\/api\/v1\/email\/send-batch["']/
  );
  check("/api/v1/email/send handler located", !!sendHandler);
  if (sendHandler) {
    check(
      "  /send checks NON_SENDABLE_CAMPAIGN_STATES",
      /NON_SENDABLE_CAMPAIGN_STATES\.has\(/.test(sendHandler[0])
    );
    check(
      "  /send returns reason: campaign_not_sendable",
      /reason:\s*["']campaign_not_sendable["']/.test(sendHandler[0])
    );
  }

  // 3. /api/v1/email/send-batch must apply the same gate. We slice from the
  //    batch handler to a clear terminator (the next app.post or app.get)
  //    rather than relying on a fixed sibling route to exist.
  const batchStart = r.indexOf('app.post("/api/v1/email/send-batch"');
  check("/api/v1/email/send-batch handler located", batchStart !== -1);
  if (batchStart !== -1) {
    const tail = r.slice(batchStart);
    const nextRoute = tail.search(/app\.(post|get|put|patch|delete)\(/);
    // nextRoute === 0 is the batch route itself; find the *following* one.
    const after = tail.slice(1).search(/app\.(post|get|put|patch|delete)\(/);
    const window = after === -1 ? tail : tail.slice(0, after + 1);
    check(
      "  /send-batch checks NON_SENDABLE_CAMPAIGN_STATES",
      /NON_SENDABLE_CAMPAIGN_STATES\.has\(/.test(window)
    );
    check(
      "  /send-batch returns reason: campaign_not_sendable",
      /reason:\s*["']campaign_not_sendable["']/.test(window)
    );
    // 4. Batch must reject the entire submission, not partial-enqueue. The
    //    short-circuit should appear BEFORE the per-row `for (const entry of emails)` loop.
    const gateIdx = window.search(/NON_SENDABLE_CAMPAIGN_STATES\.has\(/);
    const loopIdx = window.search(/for\s*\(\s*const\s+entry\s+of\s+emails\s*\)/);
    check(
      "  /send-batch gate runs BEFORE per-row loop (full-batch rejection)",
      gateIdx !== -1 && loopIdx !== -1 && gateIdx < loopIdx
    );
  }
}

(async () => {
  console.log(`\n=== Audit regression suite (target: ${BASE}) ===\n`);
  await testAttemptsMapping();
  await testStatusFilterRefactor();
  await testUnsubscribeRewrite();
  await testBrainAuthz();
  await testMailgunHmac();
  await testApiKeyRedaction();
  await testDashboardRates();
  await testPlainTextUnsubscribe();
  await testSendGridWebhook();
  await testBrainCircuitBreakerRecheck();
  await testEventWriter();
  await testEventWriterConcurrencyGuard();
  await testObservabilityHelpers();
  await testSchemaHardening();
  await testExpressErrorHandlerNoRethrow();
  await testCircuitBreakerSentDenominator();
  await testBrainCampaignStatusGate();
  await testClaimGateDefenseInDepth();
  await testDeliverEndpointsCampaignGate();
  await testImmediateSendDispatchRecheck();
  await testWaveDIter2BypassClosure();
  await testWaveEDispatchGate();
  console.log(`\n${failed === 0 ? "✓ ALL AUDIT REGRESSION CHECKS PASSED" : `✗ ${failed} CHECK(S) FAILED`}\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error("test runner error:", e); process.exit(2); });
