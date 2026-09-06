import express, { type Request, Response, NextFunction } from "express";
import crypto from "crypto";
import helmet from "helmet";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { registerRoutes } from "./routes";
import { serveStatic, mountBrandHeroes } from "./static";
import { createServer } from "http";
import { startCampaignScheduler } from "./services/campaign-scheduler";
import { startWeeklyCrons } from "./services/weekly-cron";
import { startAutoSender } from "./services/auto-sender";
import { startBrainQueueWorker } from "./services/brain-queue-worker";
import { startCallbackOutboxWorker, stopCallbackOutboxWorker } from "./services/callback-outbox-worker";
import { startEventInboxProcessor, stopEventInboxProcessor } from "./services/event-inbox-processor";
import { stopAutoSender, isAutoSenderProcessing } from "./services/auto-sender";
import { stopBrainQueueWorker, isBrainQueueWorkerProcessing } from "./services/brain-queue-worker";
// 2026-05-09: orphaned-worker shutdown wiring (Audit). Without these,
// SIGTERM left their setIntervals running until the 30s hard-kill — they
// could fire one more DB query mid-shutdown after the pool was closed,
// emitting "Cannot use a pool after calling end" errors and (worse) lose
// in-flight work without a clean exit code.
import { stopDeliveryTestScheduler } from "./services/delivery-test-scheduler";
import { stopQueueExpirySweeper } from "./services/queue-expiry-sweeper";
import { purgeExpiredIdempotencyKeys } from "./utils/idempotency";
import { warmupScheduler } from "./services/warmup-scheduler";
import { storage } from "./storage";
import { pool, getPoolStats } from "./db";
import { initEventWriter, stopAndDrain as stopEventWriterAndDrain, getEventWriterStats } from "./utils/event-writer";

// T-H8: Initialize the resilient event writer with the prod pool. Must
// happen before any webhook handler can fire, so we do it at module load.
initEventWriter(pool);

process.on("unhandledRejection", (reason) => {
  console.error("[PROCESS] Unhandled rejection (kept alive):", reason instanceof Error ? reason.message : String(reason));
});
process.on("uncaughtException", (err) => {
  console.error("[PROCESS] Uncaught exception (kept alive):", err.message);
});

declare module "express-session" {
  interface SessionData {
    isAuthenticated: boolean;
    loginTime: number;
  }
}

// ============================================================================
// Dev → prod safety rails (added 2026-05-03 after dashboard 500 incident)
// ----------------------------------------------------------------------------
// When the workspace is pointed at OVH prod via OVH_DATABASE_URL, two things
// must NOT happen by default:
//   (1) Background workers (callback-outbox, schedulers, brain-worker, etc.)
//       running write operations against prod from a dev session.
//   (2) Silent startup with the operator unaware they just attached a dev
//       process to prod.
// Both are gated by explicit env opt-in; readonly enforcement is in server/db.ts.
// ============================================================================
const IS_PROD = process.env.NODE_ENV === "production";
const TARGETS_OVH_PROD = !!process.env.OVH_DATABASE_URL;
// Workers default ON in production, OFF in dev. Override via env.
const RUN_BACKGROUND_WORKERS = process.env.RUN_BACKGROUND_WORKERS
  ? process.env.RUN_BACKGROUND_WORKERS === "true"
  : IS_PROD;
if (TARGETS_OVH_PROD && !IS_PROD) {
  console.warn("[startup] ⚠️  Dev workspace is connected to OVH PRODUCTION database.");
  console.warn("[startup] ⚠️  Background workers default to DISABLED — set RUN_BACKGROUND_WORKERS=true to enable.");
  console.warn("[startup] ⚠️  DB connections default to READ-ONLY — set ALLOW_PROD_DB_FROM_DEV=true to allow writes.");
}
if (RUN_BACKGROUND_WORKERS) {
  console.log(`[startup] Background workers ENABLED (NODE_ENV=${process.env.NODE_ENV || 'unset'}, OVH_target=${TARGETS_OVH_PROD})`);
} else {
  console.log(`[startup] Background workers DISABLED (set RUN_BACKGROUND_WORKERS=true to enable). Web server still serves API/UI.`);
}

const app = express();
const httpServer = createServer(app);

app.set("trust proxy", 1);

// Wave E (2026-05-04) — security headers via helmet. Configuration tuned for
// MailForge: HSTS enabled (TLS terminates at nginx but trust-proxy=1 makes
// req.secure honest), frameguard SAMEORIGIN (the dashboard renders iframes
// of itself for previews), x-content-type-options nosniff, no powered-by.
// CSP is intentionally permissive on `img-src` and `connect-src` because the
// app renders user-supplied campaign HTML in template previews; CSP runs in
// `report-only` first so we can see violations without breaking the dashboard.
// Tracking pixel + click-redirect endpoints serve under the t.<domain>
// vhost handled by nginx, not Express, so CSP here applies only to the
// admin UI bundle.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
      "style-src": ["'self'", "'unsafe-inline'", "https:", "data:"],
      "img-src": ["'self'", "data:", "blob:", "https:", "http:"],
      "font-src": ["'self'", "data:", "https:"],
      "connect-src": ["'self'", "https:", "wss:", "ws:"],
      "frame-src": ["'self'", "https:"],
      "frame-ancestors": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      // Wave E polish (architect follow-up): without report-uri, CSP-violation
      // telemetry is browser-console-only and not actionable. Endpoint below
      // captures violations to the structured logger so we can tighten the
      // policy incrementally before flipping reportOnly off.
      "report-uri": ["/api/csp-report"],
    },
    reportOnly: true,
  },
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: false,
  },
  frameguard: { action: "sameorigin" },
  noSniff: true,
  hidePoweredBy: true,
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));

// Wave E polish — CSP violation report sink. Helmet's report-only mode is
// only useful when violations land somewhere durable; without this endpoint
// they're confined to per-user browser consoles. Body is the legacy
// `application/csp-report` JSON shape; we accept both that and the newer
// `application/reports+json` for forward compatibility. We log at INFO so
// rate-limited grouping happens at the structured-logger layer.
// Audit fix M13 (2026-05-21): strip query strings and fragments from URLs
// before logging — pages embedding unsubscribe tokens, OAuth state, or PII
// query params (e.g. ?email=…&token=…) would otherwise leak into the
// structured log stream via CSP reports. Origin+path is enough to triage a
// CSP violation; the query is never. Regression:
// script/test-batch1-security-hardening.ts [CSP-REPORT-URL-STRIPPED].
function stripUrlQueryAndFragment(u: unknown): string | undefined {
  if (typeof u !== "string" || u.length === 0) return undefined;
  // Cap length defensively — CSP allows arbitrarily long URIs.
  const capped = u.length > 2048 ? u.slice(0, 2048) : u;
  try {
    const parsed = new URL(capped);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Relative URLs / data: / about: — strip everything from '?' or '#'.
    const qIdx = capped.indexOf("?");
    const hIdx = capped.indexOf("#");
    const cut = Math.min(...[qIdx, hIdx].filter((n) => n >= 0));
    return Number.isFinite(cut) && cut >= 0 ? capped.slice(0, cut) : capped;
  }
}

app.post("/api/csp-report",
  express.json({ type: ["application/csp-report", "application/reports+json", "application/json"], limit: "16kb" }),
  (req: Request, res: Response) => {
    try {
      const report = (req.body as any)?.["csp-report"] ?? req.body ?? {};
      console.log("[csp-violation]", JSON.stringify({
        documentUri: stripUrlQueryAndFragment(report["document-uri"] || report.documentURL),
        violatedDirective: report["violated-directive"] || report.effectiveDirective,
        blockedUri: stripUrlQueryAndFragment(report["blocked-uri"] || report.blockedURL),
        sourceFile: stripUrlQueryAndFragment(report["source-file"] || report.sourceFile),
        lineNumber: report["line-number"] || report.lineNumber,
        ua: req.get("user-agent")?.slice(0, 200),
      }));
    } catch {
      // Ignore — never fail a CSP report endpoint, browsers retry forever.
    }
    res.status(204).end();
  }
);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

// Smaller default JSON limit (1mb) for the broad surface; specific large-payload
// endpoints (e.g. /api/contacts/import, /api/templates) opt-in to a larger limit
// via their own express.json({ limit: '50mb' }) middleware. This prevents a 50mb
// DoS payload from being accepted on every endpoint.
const LARGE_PAYLOAD_PATHS = [
  "/api/contacts/import",
  "/api/contacts/bulk",
  "/api/templates",
  "/api/campaigns",
];

// Whitelisted paths that skip the global authentication middleware. Defined
// here (early) because the F4 pre-body authentication gate (below) also
// needs to honor the same exemptions — so a webhook posting a 5MB body to
// /api/webhooks isn't rejected before reaching its own signature check.
// ─────────────────────────────────────────────────────────────────────────
// Audit 2026-05-09: PUBLIC_PATHS previously used `req.path.startsWith(p)`
// for every entry, which silently widened the public surface every time
// a new sub-route was added under a public prefix. Concrete leak found:
// `/api/health/postfix` (queue depth + delivery-rate alerts) was reachable
// without a session because `/api/health` matched as a prefix.
//
// New matcher: PUBLIC_EXACT_PATHS uses exact (or trailing-slash boundary)
// match; PUBLIC_PREFIX_PATHS keeps prefix semantics for the genuinely
// nested public surfaces (webhooks, brain v1 — both have their own
// signature/api-key auth at the handler level).
// ─────────────────────────────────────────────────────────────────────────
const PUBLIC_EXACT_PATHS = new Set<string>([
  "/api/auth/login",
  "/api/auth/status",
  "/api/auth/logout",
  "/api/health",
  "/api/contacts/set-language",
  "/api/track/open",
  "/api/pixel.gif",
  "/api/click",
  "/api/suppression/check-bulk",
]);
// Prefix entries MUST end in "/" so they only match real sub-routes
// (not arbitrary same-prefix paths). Each handler under these prefixes
// enforces its own auth (signature/HMAC for webhooks, brainApiAuth for
// /api/v1/, token-bearing magic link for unsubscribe).
const PUBLIC_PREFIX_PATHS = [
  "/api/webhooks/",      // signature/HMAC at handler
  "/api/v1/",            // brainApiAuth at handler
  "/api/unsubscribe/",   // POST /api/unsubscribe/:contactId/:brandId? (token-checked)
  "/unsubscribe/",       // GET  /unsubscribe/:contactId/:brandId? (token-checked)
];
function isPublicPath(p: string): boolean {
  if (PUBLIC_EXACT_PATHS.has(p)) return true;
  return PUBLIC_PREFIX_PATHS.some(prefix => p.startsWith(prefix));
}

// ─────────────────────────────────────────────────────────────────────────
// Audit Wave-7 F4 (2026-05-05): session and auth gate run BEFORE body parsing
// so a 50MB payload to /api/contacts/import from an unauthenticated caller
// is rejected with 401 *before* the body is read into memory. Previously the
// body parser ran first → trivial unauthenticated DoS surface.
//
// express-session reads cookies only (never req.body), so moving it ahead
// of the body parsers is safe.
// ─────────────────────────────────────────────────────────────────────────

const PgStore = connectPgSimple(session);

// In dev (i.e. when OVH_DATABASE_URL has redirected DATABASE_URL → prod),
// fall back to the original local DB for the session store so workspace
// logins do NOT pollute the production `session` table.
const SESSION_DB_URL = process.env.LOCAL_DATABASE_URL || process.env.DATABASE_URL;

// Replit's preview iframe is cross-site to the API origin. SameSite=Lax
// drops the cookie on cross-site fetch/XHR and the dashboard then renders
// 401s as zeros via `?? 0` fallbacks. Use `none` in dev (requires Secure,
// which `secure:"auto"` already sets on HTTPS) and the safer `lax` in prod
// where the API is same-origin behind nginx.
const isProd = process.env.NODE_ENV === "production";
const COOKIE_SAMESITE: "lax" | "none" = isProd ? "lax" : "none";

app.use(
  session({
    store: new PgStore({
      conString: SESSION_DB_URL,
      tableName: "session",
      pruneSessionInterval: 60 * 15,
      createTableIfMissing: true,
    }),
    secret: (() => {
      if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
      if (isProd) {
        // Fail-fast in production — silent ephemeral secret invalidates all sessions
        // on every restart and makes multi-instance scaling impossible.
        throw new Error("[Session] FATAL: SESSION_SECRET is required in production. Refusing to start with an ephemeral secret.");
      }
      const s = require("crypto").randomBytes(32).toString("hex");
      console.warn("[Session] DEV WARNING: SESSION_SECRET not set — generated ephemeral secret (sessions reset on restart). Set SESSION_SECRET for stable sessions.");
      return s;
    })(),
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: {
      secure: "auto" as any,
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: COOKIE_SAMESITE,
    },
  })
);

// Audit Wave-7 F4: pre-body authentication gate. ONLY rejects requests to
// LARGE_PAYLOAD_PATHS that are unauthenticated AND not whitelisted. Standard
// 1mb endpoints continue to flow through the existing global auth middleware
// further down, so behavior for normal API calls is unchanged.
app.use(async (req: Request, res: Response, next: NextFunction) => {
  const useLarge = LARGE_PAYLOAD_PATHS.some(p => req.path.startsWith(p));
  if (!useLarge) return next();
  if (isPublicPath(req.path)) return next();

  if (req.session?.isAuthenticated) return next();

  const apiKeyHeader = req.headers["x-api-key"] as string | undefined;
  const bearerHeader = (() => {
    const a = req.headers["authorization"];
    if (typeof a !== "string") return undefined;
    const m = a.match(/^Bearer\s+(.+)$/i);
    return m ? m[1] : undefined;
  })();
  const supplied = (typeof apiKeyHeader === "string" && apiKeyHeader) || bearerHeader || "";

  // (Audit Wave-7 follow-up #2, 2026-05-05): also accept BRAIN_API_KEY env
  // match so Brain's mf_* service-to-service key works on LARGE_PAYLOAD_PATHS
  // (e.g. /api/contacts/import, /api/campaigns) without requiring an
  // api_keys table entry. Mirrors the pattern at routes.ts:5414.
  // Byte-length pre-check (not string .length — UTF-16 code units would
  // mis-compare for any non-ASCII key and crash timingSafeEqual).
  const brainEnv = process.env.BRAIN_API_KEY || "";
  if (supplied && brainEnv) {
    const a = Buffer.from(supplied);
    const b = Buffer.from(brainEnv);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  }

  if (supplied) {
    try {
      const apiKey = await storage.getApiKeyByKey(supplied);
      if (apiKey) {
        // Audit 2026-07-11: fire-and-forget is fine (lastUsed is advisory) but
        // silent swallowing hid DB errors — log them so a broken write surfaces.
        storage.updateApiKeyLastUsed(apiKey.id).catch((e) =>
          console.warn("[auth/pre-body] updateApiKeyLastUsed failed:", e instanceof Error ? e.message : e));
        return next();
      }
    } catch (err) {
      console.error("[auth/pre-body] API key validation error:", err);
    }
  }

  // Reject before the body parser allocates up to 50MB.
  return res.status(401).json({ error: "Unauthorized", code: "PRE_BODY_AUTH_REQUIRED" });
});

const largeJson = express.json({
  limit: '50mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
});
const standardJson = express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
});
app.use((req, res, next) => {
  const useLarge = LARGE_PAYLOAD_PATHS.some(p => req.path.startsWith(p));
  return (useLarge ? largeJson : standardJson)(req, res, next);
});

app.use(express.urlencoded({ extended: false }));

// Friendly 413 for body-parser "entity.too.large" — emits a structured JSON shape so
// API clients can branch on `code` instead of parsing free-form messages.
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err && (err.type === "entity.too.large" || err.status === 413)) {
    return res.status(413).json({
      error: "payload_too_large",
      message: "Request body exceeds the server payload limit. Optimize embedded assets or chunk the request.",
      code: "MAILFORGE_LIMIT_EXCEEDED",
      limitBytes: typeof err.limit === "number" ? err.limit : undefined,
    });
  }
  next(err);
});

app.use(async (req: Request, res: Response, next: NextFunction) => {
  if (!req.path.startsWith("/api/")) {
    return next();
  }

  if (isPublicPath(req.path)) {
    return next();
  }

  if (!process.env.ADMIN_PASSWORD) {
    console.error("[SECURITY] ADMIN_PASSWORD not set — rejecting request. Set ADMIN_PASSWORD to enable access.");
    return res.status(503).json({ error: "Server misconfigured — authentication not available" });
  }

  if (req.session?.isAuthenticated) {
    return next();
  }

  const apiKeyHeader = req.headers["x-api-key"] as string | undefined;
  const bearerHeader = (() => {
    const a = req.headers["authorization"];
    if (typeof a !== "string") return undefined;
    const m = a.match(/^Bearer\s+(.+)$/i);
    return m ? m[1] : undefined;
  })();
  const suppliedKey = (typeof apiKeyHeader === "string" && apiKeyHeader) || bearerHeader || "";

  // (Audit Wave-7 follow-up #2, 2026-05-05): accept BRAIN_API_KEY env match
  // as a third auth path so Brain's mf_* service-to-service key works on the
  // entire non-/api/v1 surface (/api/queue, /api/contacts, /api/segments/*,
  // etc.) without requiring an api_keys table entry. Same pattern as the
  // pre-body gate above and the check-bulk inline guard at routes.ts:5414.
  // Byte-length pre-check (not string .length — see pre-body gate comment).
  const brainEnv = process.env.BRAIN_API_KEY || "";
  if (suppliedKey && brainEnv) {
    const a = Buffer.from(suppliedKey);
    const b = Buffer.from(brainEnv);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  }

  if (suppliedKey) {
    try {
      const apiKey = await storage.getApiKeyByKey(suppliedKey);
      if (apiKey) {
        // Audit 2026-07-11: fire-and-forget is fine (lastUsed is advisory) but
        // silent swallowing hid DB errors — log them so a broken write surfaces.
        storage.updateApiKeyLastUsed(apiKey.id).catch((e) =>
          console.warn("[auth] updateApiKeyLastUsed failed:", e instanceof Error ? e.message : e));
        return next();
      }
    } catch (err) {
      console.error("[auth] API key validation error:", err);
    }
    return res.status(401).json({ error: "Invalid API key" });
  }

  return res.status(401).json({ error: "Unauthorized" });
});

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

// Audit Wave-7 F6 (2026-05-05): redact + truncate the response-body preview
// before logging. The previous version did `JSON.stringify(capturedJsonResponse)`
// in full and emitted it to stdout — so any endpoint returning an API key,
// SMTP password, DKIM private key, or session token wrote those secrets to
// the console (and from there to log shippers / disk). We now:
//   1) Recursively replace values for any key in REDACTED_KEYS with "[REDACTED]"
//   2) Truncate the resulting string to MAX_LOG_BODY_CHARS
const REDACTED_KEYS = new Set<string>([
  "apikey", "api_key", "password", "passwd", "secret", "token",
  "dkimprivatekey", "dkim_private_key", "smtppassword", "smtp_password",
  "sessionsecret", "session_secret", "authorization", "x-api-key",
  "clientsecret", "client_secret", "refreshtoken", "refresh_token",
  "accesstoken", "access_token", "privatekey", "private_key",
  // 2026-05-09: Cloudflare per-zone API tokens are full-scope DNS write
  // creds — leaking one lets an attacker redirect a sending domain to
  // their own MX. Browser logs confirmed `cloudflareApiToken` appearing
  // in /api/domains response previews. Both the log redaction (this
  // set) and the route response (server/routes.ts /api/domains) need
  // to strip it; this is the log half.
  "cloudflareapitoken", "cloudflare_api_token", "cloudflareapikey",
  "ovhconsumerkey", "ovh_consumer_key", "ovhappsecret", "ovh_app_secret",
  "webhooksecret", "webhook_secret",
]);
const MAX_LOG_BODY_CHARS = 500;

function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 6 || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map(v => redactForLog(v, depth + 1));
  if (typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactForLog(v, depth + 1);
    }
  }
  return out;
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        try {
          let preview = JSON.stringify(redactForLog(capturedJsonResponse));
          if (preview.length > MAX_LOG_BODY_CHARS) {
            preview = preview.slice(0, MAX_LOG_BODY_CHARS) + `…[truncated ${preview.length - MAX_LOG_BODY_CHARS}b]`;
          }
          logLine += ` :: ${preview}`;
        } catch {
          // Stringify failures (circular refs etc.) — log a marker, never throw.
          logLine += ` :: [unserializable]`;
        }
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    if (!res.headersSent) {
      res.status(status).json({ message });
    }
    // Log the error instead of rethrowing — rethrowing after sending a response
    // triggers an unhandled exception in Express's error pipeline (and could be
    // surfaced as a 500 to the client a second time, or crash the process).
    console.error("[express:error]", err instanceof Error ? err.stack || err.message : err);
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    // Mount brand-heroes BEFORE Vite middleware so missing assets return
    // a real 404 instead of being swallowed by Vite's SPA catch-all.
    mountBrandHeroes(app);
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      reusePort: true,
    },
    () => {
      log(`serving on port ${port}`);

      // ISP throttle state restore + 5min persistence loop. Persistence is a DB
      // WRITE on a timer, so gate behind RUN_BACKGROUND_WORKERS to prevent dev
      // workspaces (which default to read-only against prod) from attempting it.
      if (RUN_BACKGROUND_WORKERS) {
        import("./services/isp-throttle-manager").then(({ ispThrottleManager }) => {
          storage.loadIspThrottleStates().then(states => {
            if (states.length > 0) {
              ispThrottleManager.importState(states);
            }
          }).catch(err => log(`ISP throttle state restore failed (table may not exist yet): ${err}`, "startup"));

          // B-AUDIT-2026-05-22 (round 3): retry-with-backoff on persistence
          // failure. Pre-fix a transient DB hiccup (failover, lock contention,
          // role-readonly flip) meant ISP throttle state drifted from the
          // in-memory truth for up to 5 minutes until the next tick. The
          // throttle manager itself is the source-of-truth for live decisions
          // so deliverability isn't immediately impacted, but a restart
          // landing in that 5-min window would resurrect stale state.
          // Retry once after 30s on failure; if THAT also fails, the regular
          // 5-min tick takes over (and the warn log surfaces the drift).
          const persistOnce = async (): Promise<boolean> => {
            try {
              const exported = ispThrottleManager.exportState();
              if (exported.length > 0) {
                await storage.saveIspThrottleStates(exported);
              }
              return true;
            } catch (err) {
              console.warn("[isp-throttle] Failed to persist state:", err instanceof Error ? err.message : String(err));
              return false;
            }
          };
          setInterval(async () => {
            const ok = await persistOnce();
            if (!ok) {
              // Bounded retry — fire-and-forget, doesn't block the next tick.
              setTimeout(() => { void persistOnce(); }, 30_000);
            }
          }, 5 * 60 * 1000);
        });
      }

      // Background workers — gated by RUN_BACKGROUND_WORKERS to prevent dev
      // sessions from running pollers/writers against prod DB by default.
      if (RUN_BACKGROUND_WORKERS) {
        startCampaignScheduler();
        startWeeklyCrons();
        startAutoSender();
        startBrainQueueWorker();
        startCallbackOutboxWorker();
        // T-9.5 #2: durable webhook event queue processor
        startEventInboxProcessor(pool);

        import("./services/queue-expiry-sweeper")
          .then(({ startQueueExpirySweeper }) => startQueueExpirySweeper())
          .catch(err => console.warn("[queue-expiry-sweeper] failed to start:", err instanceof Error ? err.message : err));

        // B-PROMO 2026-05-22: hourly retention sweep for promotion_sends
        // (default 30d via PROMOTION_FEED_RETENTION_DAYS). Self-bounded
        // by BATCH_LIMIT so a single run never lock-bombs the table.
        import("./services/promotion-sends-sweeper")
          .then(({ startPromotionSendsSweeper }) => startPromotionSendsSweeper())
          .catch(err => console.warn("[promotion-sweeper] failed to start:", err instanceof Error ? err.message : err));

        // Real Postfix delivery monitoring (replaces synthetic delivered=sent
        // accounting). Self-disables if /var/log/mail.log isn't readable, so
        // the dev workspace is unaffected.
        import("./services/postfix-monitor")
          .then(({ postfixMonitor }) => postfixMonitor.start())
          .catch(err => console.warn("[postfix-monitor] failed to start:", err instanceof Error ? err.message : err));

        // Hourly purge of expired idempotency keys
        setInterval(() => {
          purgeExpiredIdempotencyKeys()
            .then(n => { if (n > 0) log(`Purged ${n} expired idempotency keys`, "idempotency"); })
            .catch(err => console.warn(`[idempotency] purge failed: ${err instanceof Error ? err.message : err}`));
        }, 60 * 60 * 1000);

        warmupScheduler.start();
        log("WarmupScheduler started - daily counters reset at midnight, warmup days advance automatically", "warmup");
        import("./services/delivery-test-scheduler").then(({ startDeliveryTestScheduler }) => {
          startDeliveryTestScheduler();
          log("DeliveryTestScheduler started - automated inbox placement testing enabled", "delivery-scheduler");
        }).catch(err => {
          log(`DeliveryTestScheduler failed to start: ${err}`, "delivery-scheduler");
        });

        // Periodic DNS validator: checks SPF/DKIM/DMARC for all sending domains every 60 minutes
        import("./services/dns-monitor").then(({ dnsMonitorService }) => {
          const runDnsCheck = async () => {
            try {
              const results = await dnsMonitorService.monitorAllDomains();
              const issues = results.filter(r => r.status !== "pass");
              if (issues.length > 0) {
                log(`DNS validator: ${issues.length}/${results.length} domains have issues: ${issues.map(i => `${i.domain}(${i.status})`).join(", ")}`, "dns-monitor");
              } else {
                log(`DNS validator: all ${results.length} domains pass SPF/DKIM/DMARC`, "dns-monitor");
              }
            } catch (err) {
              log(`DNS validator run failed: ${err instanceof Error ? err.message : String(err)}`, "dns-monitor");
            }
          };
          setTimeout(runDnsCheck, 30 * 1000); // first run after 30s
          setInterval(runDnsCheck, 60 * 60 * 1000); // every 60 minutes
          log("DNS validator scheduled (every 60 minutes)", "dns-monitor");
        }).catch(err => log(`DNS validator failed to start: ${err}`, "dns-monitor"));

        // Periodic node health check: updates last_health_check + records reputation snapshots every 15 minutes
        import("./services/node-health-monitor").then(({ nodeHealthMonitor }) => {
          const runHealthCheck = async () => {
            try {
              const allNodes = await storage.getNodes();
              const active = allNodes.filter(n => n.status === "active" || n.status === "warming");
              for (const node of active) {
                try {
                  await nodeHealthMonitor.getNodeSnapshot(node.id);
                  await pool.query(`UPDATE nodes SET last_health_check = NOW() WHERE id = $1`, [node.id]);
                } catch (err) {
                  log(`Health check failed for node ${node.id}: ${err instanceof Error ? err.message : String(err)}`, "node-health");
                }
              }
              log(`Node health check completed for ${active.length} active nodes`, "node-health");
            } catch (err) {
              log(`Node health check run failed: ${err instanceof Error ? err.message : String(err)}`, "node-health");
            }
          };
          setTimeout(runHealthCheck, 60 * 1000); // first run after 60s
          setInterval(runHealthCheck, 15 * 60 * 1000); // every 15 minutes
          log("Node health monitor scheduled (every 15 minutes)", "node-health");
        }).catch(err => log(`Node health monitor failed to start: ${err}`, "node-health"));
      } else {
        log("Background workers SKIPPED (RUN_BACKGROUND_WORKERS!=true). Web server runs read-only.", "startup");
      }

    },
  );

  // ===========================================================================
  // T-9.5 #3: UNIFIED graceful shutdown.
  //
  // Replaces the previous TWO independent SIGTERM handlers (worker-stop +
  // HTTP-close) which had non-deterministic ordering. Now executes a single
  // ordered drain:
  //   1. Set global `__mailforgeShuttingDown=true` → /api/health returns 503
  //   2. Stop claiming new work in auto-sender + brain-queue-worker
  //   3. Wait up to 25s for in-flight processBatch() calls to finish
  //   4. Stop callback-outbox + event-inbox-processor (their pollers)
  //   5. Flush event-writer's in-memory retry queue
  //   6. Close HTTP server (refuses new connections, drains existing)
  //   7. Close DB pool
  //   8. process.exit(0)
  //
  // PM2 default kill_timeout is 1600ms — set kill_timeout=30000 in
  // ecosystem.config.cjs to give us the full 25s drain window.
  // ===========================================================================
  let shuttingDown = false;
  const SHUTDOWN_DRAIN_TIMEOUT_MS = 25_000;
  const SHUTDOWN_HARD_TIMEOUT_MS = 30_000;

  const gracefulShutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    (global as any).__mailforgeShuttingDown = true;
    log(`${signal} received — beginning unified graceful shutdown`, "lifecycle");

    // Hard ceiling: even if every step hangs, we exit.
    const hardKill = setTimeout(() => {
      log(`HARD shutdown timeout (${SHUTDOWN_HARD_TIMEOUT_MS}ms) — forcing exit(1)`, "lifecycle");
      process.exit(1);
    }, SHUTDOWN_HARD_TIMEOUT_MS);
    hardKill.unref();

    try {
      // STEP 1: signal workers to stop claiming new work
      log("step 1/7: signaling workers to stop claiming new work", "lifecycle");
      if (RUN_BACKGROUND_WORKERS) {
        try { stopAutoSender(); } catch (e) { console.warn(`shutdown stopAutoSender: ${e}`); }
        try { stopBrainQueueWorker(); } catch (e) { console.warn(`shutdown stopBrainQueueWorker: ${e}`); }
        // 2026-05-09: also stop secondary periodic workers so their
        // setIntervals don't fire one more DB query after the pool is
        // closed in step 6. These run on coarse schedules (15m–60m), so
        // stopping them here is purely cleanup — no in-flight drain
        // needed. Skipped silently if module never started.
        try { stopDeliveryTestScheduler(); } catch (e) { console.warn(`shutdown stopDeliveryTestScheduler: ${e}`); }
        try { stopQueueExpirySweeper(); } catch (e) { console.warn(`shutdown stopQueueExpirySweeper: ${e}`); }
        try {
          // Class-instance workers — start() is conditional in routes.ts,
          // so dynamic import + soft stop avoids a ReferenceError when
          // they were never started.
          const { infraLifecycleManager } = await import("./services/infrastructure-lifecycle-manager");
          infraLifecycleManager.stop(); // also internally stops reputationMonitor
        } catch (e) { console.warn(`shutdown infraLifecycleManager.stop: ${e}`); }
        try {
          const { dmarcReportsService } = await import("./services/dmarc-reports");
          dmarcReportsService.stop();
        } catch (e) { console.warn(`shutdown dmarcReportsService.stop: ${e}`); }
      }

      // STEP 2: wait for in-flight to complete (≤25s)
      log("step 2/7: waiting for in-flight batches to finish", "lifecycle");
      const drainDeadline = Date.now() + SHUTDOWN_DRAIN_TIMEOUT_MS;
      while (Date.now() < drainDeadline) {
        const autoBusy = RUN_BACKGROUND_WORKERS && isAutoSenderProcessing();
        const brainBusy = RUN_BACKGROUND_WORKERS && isBrainQueueWorkerProcessing();
        if (!autoBusy && !brainBusy) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const drainStillBusy = RUN_BACKGROUND_WORKERS &&
        (isAutoSenderProcessing() || isBrainQueueWorkerProcessing());
      if (drainStillBusy) {
        log("WARN: in-flight batches did NOT drain within window — proceeding anyway", "lifecycle");
      } else {
        log("in-flight batches drained cleanly", "lifecycle");
      }

      // STEP 3: stop callback-outbox + event-inbox-processor pollers
      log("step 3/7: stopping outbox + inbox-processor pollers", "lifecycle");
      if (RUN_BACKGROUND_WORKERS) {
        try { stopCallbackOutboxWorker(); } catch (e) { console.warn(`shutdown stopCallbackOutboxWorker: ${e}`); }
        try { await stopEventInboxProcessor(); } catch (e) { console.warn(`shutdown stopEventInboxProcessor: ${e}`); }
      }

      // STEP 4: flush event-writer in-memory retry queue
      log("step 4/7: flushing event-writer retry queue", "lifecycle");
      try {
        const remaining = await stopEventWriterAndDrain(8000);
        const stats = getEventWriterStats();
        log(`event-writer drained: ${remaining} events remaining; inserted=${stats.inserted} dropped=${stats.dropped}`, "lifecycle");
      } catch (e) {
        console.warn(`shutdown event-writer drain: ${e}`);
      }

      // STEP 5: close HTTP server (refuses new connections, drains existing)
      log("step 5/7: closing HTTP server", "lifecycle");
      await new Promise<void>((resolve) => {
        const closeTimeout = setTimeout(() => {
          log("HTTP close timed out (5s) — proceeding", "lifecycle");
          resolve();
        }, 5000);
        httpServer.close(() => {
          clearTimeout(closeTimeout);
          log("HTTP server closed", "lifecycle");
          resolve();
        });
      });

      // STEP 6: close DB pool
      log("step 6/7: closing DB pool", "lifecycle");
      try {
        await (pool as any).end?.();
        log("DB pool closed", "lifecycle");
      } catch (err) {
        log(`DB pool close error: ${err}`, "lifecycle");
      }

      // STEP 7: clean exit
      log("step 7/7: shutdown complete — exit(0)", "lifecycle");
      clearTimeout(hardKill);
      process.exit(0);
    } catch (err) {
      log(`shutdown error: ${err instanceof Error ? err.message : String(err)} — forcing exit(1)`, "lifecycle");
      clearTimeout(hardKill);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
  process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });
})();
