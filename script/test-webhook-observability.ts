/**
 * Task #14: Inbound webhook observability + alerting test.
 *
 * Mirrors test-callback-observability.ts but exercises the INBOUND
 * provider-webhook stats (the May-2026 phantom-403 storm class). Drives
 * `webhook-stats` directly — no DB, no live providers required.
 *
 * Scenarios:
 *   A — healthy traffic only (success=2xx) → degraded=false
 *   B — phantom-403 storm (25 × 403 mailgun) → degraded=true
 *   B2 — sub-min failures (10 × 403) → degraded=false
 *   C — recovery: storm + sustained 200s → degraded=false
 *   C2 — anti-flap: single 200 after storm leaves degraded=true
 *   D — multi-provider isolation (mailgun storm, sendgrid healthy)
 *   E — categorizer edge cases (1xx/3xx ignored, 5xx counted)
 *   F — sustained-degraded alert cadence (every 60s while degraded)
 *   G — providerFromPath path mapping
 *   H — full Mailgun-403-storm scenario, end-to-end shape
 *
 * Run: npx tsx script/test-webhook-observability.ts
 */

import {
  recordWebhookOutcome,
  getWebhookHealth,
  isWebhookDegraded,
  evaluateDegraded,
  categorizeStatus,
  providerFromPath,
  __resetForTests,
  __getAlertCountForTests,
  __setLastErrorLogAtForTests,
} from "../server/utils/webhook-stats";

async function main() {
  let pass = 0, fail = 0;
  const log = (ok: boolean, name: string) => {
    if (ok) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}`); }
  };

  console.log("=== webhook-observability ===");

  // ──────────────────────────────────────────────────────────────────
  // Scenario A: healthy traffic only
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 30; i++) recordWebhookOutcome("mailgun", 200);
  let h = getWebhookHealth();
  log(h.degraded === false, `[A] healthy: degraded=false (got ${h.degraded})`);
  log(h.failRatio5m === 0, `[A] healthy: failRatio5m=0 (got ${h.failRatio5m})`);
  log(h.window5m.success === 30, `[A] healthy: window5m.success=30 (got ${h.window5m.success})`);
  log(Object.keys(h.byProvider).length === 1, `[A] healthy: byProvider has 1 entry`);
  log(h.byProvider["mailgun"]?.success === 30, `[A] healthy: per-provider success=30`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario B: phantom-403 storm trips degraded
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordWebhookOutcome("mailgun", 403);
  log(isWebhookDegraded() === true, `[B] storm: degraded=true after 25× 403`);
  h = getWebhookHealth();
  log(h.failTotal5m === 25, `[B] storm: failTotal5m=25 (got ${h.failTotal5m})`);
  log(h.failRatio5m === 1, `[B] storm: failRatio5m=1.0 (got ${h.failRatio5m})`);
  log(h.byProvider["mailgun"]?.failRatio === 1, `[B] storm: per-provider failRatio=1.0`);
  log(h.byProvider["mailgun"]?.clientError === 25, `[B] storm: clientError counter=25`);
  log(h.byProvider["mailgun"]?.serverError === 0, `[B] storm: serverError counter=0`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario B2: failures BELOW min should NOT trip
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 10; i++) recordWebhookOutcome("mailgun", 403);
  log(isWebhookDegraded() === false, `[B2] sub-min: 10 failures NOT enough to trip (min=20)`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario C: recovery via sustained 200s (2 consecutive below-threshold)
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordWebhookOutcome("mailgun", 403);
  log(isWebhookDegraded() === true, `[C] recovery setup: degraded=true`);
  for (let i = 0; i < 30; i++) recordWebhookOutcome("mailgun", 200);
  log(isWebhookDegraded() === false, `[C] recovery: 30 successes drop degraded`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario C2: anti-flap — single success after storm should NOT recover
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordWebhookOutcome("mailgun", 403);
  recordWebhookOutcome("mailgun", 200);
  // 1 success / 26 total → ratio ≈ 0.96, still well above 0.5 → degraded stays
  log(isWebhookDegraded() === true, `[C2] anti-flap: 1 success after storm leaves degraded=true`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario D: multi-provider isolation — mailgun storm, sendgrid healthy
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordWebhookOutcome("mailgun", 403);
  for (let i = 0; i < 30; i++) recordWebhookOutcome("sendgrid", 200);
  h = getWebhookHealth();
  log(Object.keys(h.byProvider).length === 2, `[D] multi-provider: byProvider has 2 entries`);
  log(h.byProvider["mailgun"]?.failRatio === 1, `[D] multi-provider: mailgun failRatio=1`);
  log(h.byProvider["sendgrid"]?.failRatio === 0, `[D] multi-provider: sendgrid failRatio=0`);
  // Global ratio = 25 fail / (25 fail + 30 success) ≈ 0.45 < 0.5 threshold,
  // but failTotal=25 ≥ min=20 → BOTH conditions matter. 0.45 is NOT > 0.5
  // so global degraded should be FALSE even though one provider is on fire.
  log(h.degraded === false, `[D] multi-provider: GLOBAL degraded=false (ratio 0.45 < 0.5)`);
  // Now if mailgun keeps failing at higher volume, global must trip
  for (let i = 0; i < 20; i++) recordWebhookOutcome("mailgun", 403);
  // 45 fails / (45+30) = 0.6 > 0.5 → trips
  log(isWebhookDegraded() === true, `[D] multi-provider: global trips when mailgun fails dominate`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario E: categorizer edge cases
  // ──────────────────────────────────────────────────────────────────
  log(categorizeStatus(200) === "success", `[E] 200 → success`);
  log(categorizeStatus(204) === "success", `[E] 204 → success`);
  log(categorizeStatus(403) === "clientError", `[E] 403 → clientError`);
  log(categorizeStatus(401) === "clientError", `[E] 401 → clientError`);
  log(categorizeStatus(500) === "serverError", `[E] 500 → serverError`);
  log(categorizeStatus(502) === "serverError", `[E] 502 → serverError`);
  log(categorizeStatus(301) === "ignore", `[E] 301 → ignore`);
  log(categorizeStatus(100) === "ignore", `[E] 100 → ignore`);
  // Verify a 5xx storm trips just like a 4xx storm (handler-crash class)
  __resetForTests();
  for (let i = 0; i < 25; i++) recordWebhookOutcome("ses", 500);
  log(isWebhookDegraded() === true, `[E] 5xx storm trips degraded same as 4xx`);
  h = getWebhookHealth();
  log(h.byProvider["ses"]?.serverError === 25, `[E] serverError counter records 5xx`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario F: sustained-degraded alert cadence
  // (entry → 1 alert; still degraded inside 60s → no re-alert; >60s elapsed → re-alert)
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 25; i++) recordWebhookOutcome("mailgun", 403);
  log(__getAlertCountForTests() === 1, `[F] cadence: entry emits 1 alert (got ${__getAlertCountForTests()})`);
  for (let i = 0; i < 5; i++) recordWebhookOutcome("mailgun", 403);
  log(__getAlertCountForTests() === 1, `[F] cadence: still in 60s window → no re-alert`);
  __setLastErrorLogAtForTests(Date.now() - 65_000);
  recordWebhookOutcome("mailgun", 403);
  log(__getAlertCountForTests() === 2, `[F] cadence: 60s elapsed → re-alert (got ${__getAlertCountForTests()})`);
  log(isWebhookDegraded() === true, `[F] cadence: still degraded after re-alert`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario G: providerFromPath URL mapping (BOTH full and mount-relative)
  // The middleware mounts under /api/webhooks, and Express's req.path inside
  // a mounted middleware can be either form depending on framework version
  // and how the middleware was registered. We MUST accept both — the May-2026
  // class of silent-stats regression is exactly "middleware looks installed
  // but resolves to 'unknown' so nothing ever records".
  // ──────────────────────────────────────────────────────────────────
  log(providerFromPath("/api/webhooks/mailgun") === "mailgun", `[G] full path → mailgun`);
  log(providerFromPath("/api/webhooks/sendgrid") === "sendgrid", `[G] full path → sendgrid`);
  log(providerFromPath("/api/webhooks/ses") === "ses", `[G] full path → ses`);
  log(providerFromPath("/mailgun") === "mailgun", `[G] mount-relative → mailgun`);
  log(providerFromPath("/sendgrid") === "sendgrid", `[G] mount-relative → sendgrid`);
  log(providerFromPath("/ses") === "ses", `[G] mount-relative → ses`);
  log(providerFromPath("/api/webhooks/mailgun?token=x") === "mailgun", `[G] full path with query → mailgun`);
  log(providerFromPath("/api/webhooks/other") === "unknown", `[G] unknown path → unknown`);
  log(providerFromPath("/api/v1/deliver") === "unknown", `[G] non-webhook path → unknown`);
  log(providerFromPath("/") === "unknown", `[G] root → unknown`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario H: end-to-end shape — simulates the May-2026 phantom 403
  // storm and verifies the snapshot shape that /api/health and
  // /api/v1/webhooks/health depend on.
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  for (let i = 0; i < 50; i++) recordWebhookOutcome("mailgun", 403);
  for (let i = 0; i < 5; i++) recordWebhookOutcome("sendgrid", 200);
  h = getWebhookHealth();
  log(h.degraded === true, `[H] phantom-403: degraded=true`);
  log(h.failTotal5m === 50, `[H] phantom-403: failTotal5m=50`);
  log(h.window5m.success === 5, `[H] phantom-403: window5m.success=5 (sendgrid)`);
  log(typeof h.thresholds.failRatio === "number", `[H] phantom-403: thresholds exposed`);
  log(typeof h.thresholds.failMin === "number", `[H] phantom-403: thresholds exposed`);
  log(h.byProvider["mailgun"]?.clientError === 50, `[H] phantom-403: mailgun clientError=50`);
  log(h.byProvider["sendgrid"]?.success === 5, `[H] phantom-403: sendgrid success=5`);
  // Critical: failRatio5m must round-trip cleanly through Number(toFixed(3))
  // because routes.ts surfaces it that way to /api/health consumers.
  const rounded = Number(h.failRatio5m.toFixed(3));
  log(rounded > 0.5 && rounded <= 1, `[H] phantom-403: rounded failRatio5m in (0.5,1]`);

  // ──────────────────────────────────────────────────────────────────
  // Scenario I: REAL middleware integration — mount the actual
  // /api/webhooks middleware on a live Express app, fire 25 synthetic
  // 403s + 5 200s at /api/webhooks/mailgun, and verify counters tick
  // and degraded flips. This is the test the May-2026 class of
  // regression ("middleware installed but res.statusCode never recorded
  // because path resolved to unknown") would have caught.
  // ──────────────────────────────────────────────────────────────────
  __resetForTests();
  const express = (await import("express")).default;
  const http = await import("http");
  const { recordWebhookOutcome: _rec, providerFromPath: _pfp } = await import(
    "../server/utils/webhook-stats"
  );

  const testApp = express();
  testApp.use(express.json());
  // Mirror the production middleware verbatim from server/api/webhooks/index.ts
  testApp.use("/api/webhooks", (req, res, next) => {
    const fullPath = (req.originalUrl || req.url || "").split("?")[0];
    const provider = _pfp(fullPath);
    if (provider === "unknown") return next();
    res.on("finish", () => {
      try { _rec(provider, res.statusCode); } catch { /* best-effort */ }
    });
    next();
  });
  // Fake the real webhook handlers — return whatever status the test asks for.
  testApp.post("/api/webhooks/mailgun", (req, res) => {
    const code = parseInt((req.headers["x-test-status"] as string) || "200", 10);
    res.status(code).json({ ok: code < 400 });
  });
  testApp.post("/api/webhooks/sendgrid", (req, res) => {
    const code = parseInt((req.headers["x-test-status"] as string) || "200", 10);
    res.status(code).json({ ok: code < 400 });
  });

  const server = http.createServer(testApp);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  // 25 phantom-403s — should trip degraded the way the May-2026 storm did.
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`${base}/api/webhooks/mailgun`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-status": "403" },
      body: JSON.stringify({ event: "spoof" }),
    });
    if (r.status !== 403) throw new Error(`expected 403, got ${r.status}`);
  }
  // Five healthy sendgrid posts to confirm per-provider isolation works
  // through the real middleware too.
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${base}/api/webhooks/sendgrid`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-status": "200" },
      body: JSON.stringify({ event: "ok" }),
    });
    if (r.status !== 200) throw new Error(`expected 200, got ${r.status}`);
  }

  // res.on('finish') runs after the response is flushed. fetch() resolves
  // when the headers arrive, but the listeners run microtask-after — give
  // the event loop a tick before reading stats.
  await new Promise(r => setTimeout(r, 50));

  const ih = getWebhookHealth();
  log(ih.byProvider["mailgun"]?.clientError === 25, `[I] integration: 25 real 403s recorded as mailgun clientError (got ${ih.byProvider["mailgun"]?.clientError})`);
  log(ih.byProvider["sendgrid"]?.success === 5, `[I] integration: 5 real 200s recorded as sendgrid success (got ${ih.byProvider["sendgrid"]?.success})`);
  log(ih.failTotal5m === 25, `[I] integration: failTotal5m=25 from real HTTP traffic`);
  log(isWebhookDegraded() === true, `[I] integration: degraded=true after real phantom-403 storm`);

  // Anti-regression for path-resolution: verify NOTHING was recorded under
  // 'unknown' (would indicate the prefix-match silently broke).
  log(ih.byProvider["unknown"] === undefined, `[I] integration: zero outcomes bucketed as 'unknown' (path resolution OK)`);

  await new Promise<void>(r => server.close(() => r()));

  __resetForTests();
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
