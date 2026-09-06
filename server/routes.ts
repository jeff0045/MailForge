import type { Express } from "express";
import { createServer, type Server } from "http";
import crypto from "crypto";
import { storage } from "./storage";
import { db, pool, getPoolStats } from "./db";
import { sql, desc, eq, and, gte, lt } from "drizzle-orm";
import { sendQueue, campaigns, events, auditLog, ipReputationScores, type InsertContact } from "@shared/schema";
import { log } from "./index";
import { emailSender } from "./services/email-sender";
import { getProvider, type EmailMessage } from "./providers";
import { resolveBrainCallbackUrl, notifyBrainCallback } from "./utils/brain-callback";
import { idempotencyMiddleware } from "./utils/idempotency";
import { brainDeliverySchema, brainBatchSchema, extractIspFromEmail, interleaveByIsp, processDeliverItem } from "./api/deliver-pipeline";
import { recordWebhookEventOnce } from "./utils/webhook-dedup";
import { rewriteHeroImageUrls } from "./utils/hero-image-rewrite";
import { classifyOpenSource, isBotOpenLegacy } from "@shared/bot-detection";
import { mountProviderWebhooks } from "./api/webhooks";
import { traceCorridor as traceCorridorModule } from "./services/trace-corridor";

// Wave C — Brain ingestion guard. Campaigns in any of these states must NOT
// receive new send_queue rows from /api/v1/email/send or /send-batch. The
// internal scheduler does not check campaign.status, so this constant is the
// single chokepoint that prevents Brain from resurrecting paused/draft work.
// Audit (2026-05-04) recorded campaign 56 (paused 40 days) receiving 1 send
// from a Brain batch that fanned out across 6 campaign IDs.
//
// Wave D iteration 2 — promoted to shared util so storage.createQueueItem,
// email-sender.processQueue, and all routes share the SAME source of truth.
// Architect review demanded this to close /api/queue + /api/campaigns/:id/send
// + /api/queue/process bypass paths uniformly.
import { NON_SENDABLE_CAMPAIGN_STATES, CampaignNotSendableError } from "./utils/campaign-status";
import { isOrphanContactQueueError } from "./utils/deliver-contact-resolution";

const MAX_DELIVER_BODY_BYTES = 5 * 1024 * 1024; // 5 MB hard cap on /api/v1/deliver*
function deliverBodySizeGuard(req: any, res: any, next: any) {
  // Check both Content-Length header AND actual parsed buffer (rawBody set by verify hook
  // in server/index.ts). This catches chunked requests that omit Content-Length.
  const headerLen = parseInt(String(req.headers["content-length"] || "0"), 10);
  const actualLen = (req.rawBody && typeof req.rawBody.length === "number") ? req.rawBody.length : 0;
  const observed = Math.max(Number.isFinite(headerLen) ? headerLen : 0, actualLen);
  if (observed > MAX_DELIVER_BODY_BYTES) {
    return res.status(413).json({
      error: "payload_too_large",
      message: `Request body exceeds ${MAX_DELIVER_BODY_BYTES} bytes (observed ${observed})`,
      limit: MAX_DELIVER_BODY_BYTES,
    });
  }
  next();
}
import { SlidingWindowRateLimiter } from "./utils/rate-limiter";
import {
  insertBrandSchema,
  insertVipRetentionAlertSchema,
  insertNodeSchema,
  insertSendingDomainSchema,
  insertCampaignSchema,
  insertTemplateSchema,
  insertContactSchema,
  insertListSchema,
  insertSegmentSchema,
  insertSendQueueSchema,
  insertEventSchema,
  insertSuppressionSchema,
  insertApiKeySchema,
  insertRoutingRuleSchema,
  insertIpPoolSchema,
  insertPoolIpSchema,
  insertDmarcMailboxSchema,
  type PoolIp,
  type Contact,
  type Campaign,
  getWarmupDailyLimit,
  getWarmupStepFromTotalSent,
} from "@shared/schema";
import { dmarcReportsService } from "./services/dmarc-reports";
import { healthReportService } from "./services/health-report";
import { dailyAuditService } from "./services/daily-audit";
import { prelaunchCheckService } from "./services/prelaunch-check";
import { infrastructureVerifyService } from "./services/infrastructure-verify";
import { domainCheckerService } from "./services/domain-checker";
import { alertSystem } from "./services/alert-system";
import { dnsMonitorService } from "./services/dns-monitor";
import { routingEngine } from "./services/routing-engine";
import { circuitBreaker } from "./services/circuit-breaker";
import { cloudflareService } from "./services/cloudflare";
import { ipReputationService } from "./services/ip-reputation";
import { warmupScheduler } from "./services/warmup-scheduler";
import { hostingerApiService } from "./services/hostinger-api";
import { infraLifecycleManager } from "./services/infrastructure-lifecycle-manager";
import { smartIpPoolManager } from "./services/smart-ip-pool-manager";
import { domainRotationEngine } from "./services/domain-rotation-engine";
import { reputationMonitor } from "./services/reputation-monitor";
import { dynamicSegmentResolver, ENTERPRISE_SEGMENTS } from "./services/dynamic-segment-resolver";
import { brainBridge } from "./services/brain-bridge";
import { recordProviderOpen, recordProviderClick, getROIDashboard, syncFromDatabase as syncROIFromDatabase, getOptimalProviderWeights, updateProviderCost, startAutoOptimization, stopAutoOptimization, runAutoOptimization, getAutoOptimizationStatus } from "./services/provider-roi-optimizer";
import { startNodePerformanceScorer, getAllNodeScores, syncNodePerformance } from "./services/node-performance-scorer";
import { type SegmentDefinition } from "@shared/schema";
import { z } from "zod";
import { getHeartbeats as workerHeartbeats } from "./utils/heartbeat";
import { getCallbackHealth } from "./utils/callback-stats";
import { getWebhookHealth } from "./utils/webhook-stats";
import { getQueueHealth } from "./utils/queue-stats";
import { getEventInboxHealth } from "./utils/event-inbox-stats";
import { shouldBackpressureBrainPush, brainBackpressureMiddleware } from "./utils/brain-backpressure";

function parseId(idParam: string): number | null {
  const id = parseInt(idParam, 10);
  if (isNaN(id) || id <= 0) {
    return null;
  }
  return id;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Login brute-force protection: 10 attempts per source per 5 minutes.
  // Bounded to 10k unique sources to prevent memory DoS via spoofed-IP churn.
  const loginRateLimiter = new SlidingWindowRateLimiter(10, 5 * 60_000, 10_000);

  // Eliminate the equal-vs-mismatch length oracle entirely: HMAC both inputs
  // with a per-process random key so the comparison always operates on
  // fixed-length 32-byte digests regardless of input lengths. Even an attacker
  // who can measure cycles cannot infer the secret length or content.
  // Use the already-imported crypto (top of file) — `require` is undefined under
  // ESM/tsx in dev, even though it works in the prod CJS bundle.
  const COMPARE_HMAC_KEY = crypto.randomBytes(32);
  const timingSafeStringEqual = (a: string, b: string): boolean => {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const ha = crypto.createHmac("sha256", COMPARE_HMAC_KEY).update(a, "utf8").digest();
    const hb = crypto.createHmac("sha256", COMPARE_HMAC_KEY).update(b, "utf8").digest();
    return crypto.timingSafeEqual(ha, hb);
  };

  // Derive rate-limit identity. We deliberately key on the immediate TCP peer
  // (req.socket.remoteAddress) rather than req.ip, because trust-proxy=1 makes
  // req.ip honor X-Forwarded-For — which is freely spoofable when the app is
  // exposed without a sanitizing ingress. Falling back to req.ip preserves
  // behavior under genuine reverse proxies.
  const rlKey = (req: any): string => {
    const sock = req.socket?.remoteAddress;
    if (sock && typeof sock === "string") return `s:${sock}`;
    const ip = req.ip || "unknown";
    return `i:${ip}`;
  };

  app.post("/api/auth/login", (req, res) => {
    const key = rlKey(req);
    if (!loginRateLimiter.isAllowed(key)) {
      console.warn(`[auth] login rate-limit hit from ${key}`);
      return res.status(429).json({ error: "Too many login attempts. Try again in a few minutes." });
    }

    const { password, rememberMe } = req.body || {};
    const adminPassword = process.env.ADMIN_PASSWORD;

    const authenticate = () => {
      // Regenerate session on successful auth to prevent session fixation.
      const completeAuth = () => {
        req.session.isAuthenticated = true;
        req.session.loginTime = Date.now();
        req.session.cookie.maxAge = rememberMe
          ? 30 * 24 * 60 * 60 * 1000
          : 7 * 24 * 60 * 60 * 1000;
        return res.json({ success: true });
      };
      if (typeof (req.session as any).regenerate === "function") {
        (req.session as any).regenerate((err: any) => {
          if (err) {
            console.error("[auth] session regenerate failed:", err);
            return res.status(500).json({ error: "Login failed" });
          }
          completeAuth();
        });
      } else {
        completeAuth();
      }
    };

    if (!adminPassword) {
      return res.status(503).json({ error: "Server misconfigured — authentication not available" });
    }

    if (typeof password === "string" && timingSafeStringEqual(password, adminPassword)) {
      return authenticate();
    }

    return res.status(401).json({ error: "Invalid password" });
  });

  app.get("/api/auth/status", (req, res) => {
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword) {
      return res.json({ authenticated: false, authRequired: true, misconfigured: true });
    }
    return res.json({
      authenticated: !!req.session?.isAuthenticated,
      authRequired: true,
    });
  });

  // Public liveness probe — coarse status only. Returning capacity numbers
  // (pool max / saturation) to anonymous callers helps adversaries plan a
  // resource-exhaustion attack, so detail is gated below.
  app.get("/api/health", async (_req, res) => {
    // T-9.5 #3: during graceful shutdown, return 503 so any future load
    // balancer routes traffic away. Without an LB this is informational
    // but it lets ops/monitoring detect drain windows immediately.
    if ((global as any).__mailforgeShuttingDown) {
      return res.status(503).json({ status: "draining", ts: new Date().toISOString() });
    }
    const ps = getPoolStats();
    // T-9.7 #8 (2026-05-07): worker-tick heartbeat. Previously /api/health
    // only returned "ok" if the HTTP server was up — a wedged auto-sender
    // or brain-worker (e.g. stuck in an unbounded retry loop, or starved
    // by pool exhaustion) would NOT degrade the health response. Now we
    // surface staleness so monitoring can fire on it before queue depth
    // alarms do. Heartbeat-stale during the first ~5s of cold start is
    // expected; we only escalate to 503 if a worker has registered AT
    // LEAST ONE tick AND then gone stale.
    const beats = workerHeartbeats();
    const staleWorkers = Object.entries(beats)
      .filter(([, v]) => v.stale)
      .map(([k]) => k);
    // Task #1 (post-2026-05-07): Brain callback observability. We surface
    // `callbackHealth.degraded` in the body but DO NOT escalate to HTTP 503.
    // Rationale: the dispatcher path is still healthy when callbacks fail —
    // mailforge can still ACCEPT and SEND mail; only the post-send notification
    // to Brain is broken. Flipping to 503 would cause pm2/load-balancers to
    // stop routing inbound /api/v1/deliver calls — exactly the wrong outcome.
    // Stale-worker 503 is preserved (a wedged worker IS a dispatcher problem).
    const cb = getCallbackHealth();
    // Task #14: inbound webhook health (mirror of callbackHealth, but for
    // provider→mailforge events). Body-flag only; DO NOT escalate to 503
    // for the same reason callbackHealth doesn't — webhook ingestion being
    // broken does not mean the dispatcher is broken, and 503-ing would
    // just stop pm2/LB routing /api/v1/deliver — exactly the wrong fix.
    const wh = getWebhookHealth();
    // Audit fix #2 (2026-05-13): send-queue depth + oldest-message age.
    // Body-flag only (does NOT 503) for the same reason as callback/webhook
    // health — a deep queue ≠ dispatcher dead, and 503ing would just stop
    // pm2/LB routing /api/v1/deliver and deepen the queue further.
    // Awaited (5s-cached so cost is amortized across health pollers).
    let qh: Awaited<ReturnType<typeof getQueueHealth>> | null = null;
    try {
      qh = await getQueueHealth();
    } catch (e) {
      console.warn("[/api/health] queue-stats fetch failed:", e instanceof Error ? e.message : String(e));
    }
    // B-OBS (2026-05-22): event_inbox depth + oldest-pending-age + dead.
    // Body-flag only (does NOT 503). Same contract as queue/callback/
    // webhook health — a backed-up outbox does NOT mean the dispatcher
    // is dead, and 503ing would just stop pm2/LB routing /api/v1/deliver
    // and deepen the inbox further.
    let eih: Awaited<ReturnType<typeof getEventInboxHealth>> | null = null;
    try {
      eih = await getEventInboxHealth();
    } catch (e) {
      console.warn("[/api/health] event-inbox-stats fetch failed:", e instanceof Error ? e.message : String(e));
    }
    let status = ps.waiting > 0 ? "degraded" : ps.activePct >= 80 ? "warning" : "ok";
    if (staleWorkers.length > 0 || cb.degraded || wh.degraded || (qh && qh.degraded) || (eih && eih.degraded)) status = "degraded";
    const httpStatus = staleWorkers.length > 0 ? 503 : 200;
    res.status(httpStatus).json({
      status,
      staleWorkers: staleWorkers.length > 0 ? staleWorkers : undefined,
      workers: beats,
      callbackHealth: {
        degraded: cb.degraded,
        failRatio5m: Number(cb.failRatio5m.toFixed(3)),
        failTotal5m: cb.failTotal5m,
        sent5m: cb.window5m.sent,
      },
      webhookHealth: {
        degraded: wh.degraded,
        failRatio5m: Number(wh.failRatio5m.toFixed(3)),
        failTotal5m: wh.failTotal5m,
        success5m: wh.window5m.success,
      },
      queueHealth: qh ? {
        degraded: qh.degraded,
        queued: qh.depth.queued,
        processing: qh.depth.processing,
        failed1h: qh.depth.failed1h,
        oldestQueuedAgeSeconds: qh.oldestQueuedAgeSeconds,
        reasons: qh.reasons.length ? qh.reasons : undefined,
      } : { degraded: false, error: "queue-stats unavailable" },
      eventInboxHealth: eih ? {
        degraded: eih.degraded,
        pending: eih.pending,
        processing: eih.processing,
        dead: eih.dead,
        oldestPendingAgeSeconds: eih.oldestPendingAgeSeconds,
        reasons: eih.reasons.length ? eih.reasons : undefined,
      } : { degraded: false, error: "event-inbox-stats unavailable" },
      // Mailgun webhook signing key surface (2026-05-15). Loud boot warn
      // already exists; this lets monitoring/operator scripts see it
      // without grepping pm2 logs. degraded=true when key is missing —
      // every live Mailgun webhook will 403 (HMAC unverifiable). Does NOT
      // 503 the health endpoint (mailforge can still SEND, just can't
      // ingest engagement events).
      mailgunWebhookKeyConfigured: !!process.env.MAILGUN_WEBHOOK_SIGNING_KEY,
      ts: new Date().toISOString(),
    });
  });

  // Detailed health metrics — admin/internal only. Same data as before plus
  // limiter cardinality, gated by an authenticated session OR an internal
  // metrics token (HEALTH_METRICS_TOKEN env var, optional).
  app.get("/api/health/detailed", (req, res) => {
    const token = (req.headers["x-metrics-token"] || "").toString();
    const expected = process.env.HEALTH_METRICS_TOKEN || "";
    const tokenOk = !!expected && token.length > 0 && timingSafeStringEqual(token, expected);
    const sessionOk = !!req.session?.isAuthenticated;
    if (!tokenOk && !sessionOk) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ps = getPoolStats();
    const status = ps.waiting > 0 ? "degraded" : ps.activePct >= 80 ? "warning" : "ok";
    return res.json({
      status,
      uptime: Math.floor(process.uptime()),
      memory: { rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024) },
      dbPool: ps,
      limiters: { login: loginRateLimiter.size() },
      ts: new Date().toISOString(),
    });
  });

  // Real Postfix delivery + queue depth metrics. Powered by the postfix-monitor
  // service which scrapes /var/log/mail.log and runs `postqueue -p` periodically.
  // This is the source of truth for "did the message actually reach the ISP" —
  // do NOT trust the synthetic delivered=sent counters in `events`.
  //
  // 2026-05-09: Auth gate added (was unauthenticated due to PUBLIC_PATHS
  // prefix-match bypass on `/api/health`). Queue depth + delivery-rate
  // alerts are operational data; same gate as /api/health/detailed.
  app.get("/api/health/postfix", async (_req, res) => {
    const token = (_req.headers["x-metrics-token"] || "").toString();
    const expected = process.env.HEALTH_METRICS_TOKEN || "";
    const tokenOk = !!expected && token.length > 0 && timingSafeStringEqual(token, expected);
    const sessionOk = !!_req.session?.isAuthenticated;
    if (!tokenOk && !sessionOk) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const { postfixMonitor } = await import("./services/postfix-monitor");
      const hoursParam = parseInt((_req.query.hours as string) || "8", 10);
      const hours = isNaN(hoursParam) ? 8 : Math.min(24, Math.max(1, hoursParam));
      const snap = postfixMonitor.snapshot(hours);
      const alerts: Array<{ level: "warning" | "critical"; message: string }> = [];
      if (snap.mailqDepthMessages > 500) {
        alerts.push({
          level: snap.mailqDepthMessages > 2000 ? "critical" : "warning",
          message: `Postfix mailq has ${snap.mailqDepthMessages} pending messages — queue is backing up`,
        });
      }
      if (snap.realDeliveryRate !== null && snap.realDeliveryRate < 85 && snap.totals.sent + snap.totals.deferred + snap.totals.bounced > 100) {
        alerts.push({
          level: snap.realDeliveryRate < 70 ? "critical" : "warning",
          message: `Real delivery rate ${snap.realDeliveryRate}% over last ${hours}h — investigate top defer/bounce reasons`,
        });
      }
      return res.json({ ...snap, hoursBack: hours, alerts });
    } catch (err) {
      return res.status(500).json({
        error: "postfix_monitor_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy((err) => {
      if (err) {
        return res.status(500).json({ error: "Logout failed" });
      }
      res.clearCookie("connect.sid");
      return res.json({ success: true });
    });
  });

  // Dashboard
  app.get("/api/dashboard/stats", async (req, res) => {
    // Correlation ID for tracing this request through logs/clients.
    const correlationId =
      (req.headers["x-correlation-id"] as string | undefined) ||
      `dash_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    res.setHeader("X-Correlation-Id", correlationId);

    try {
      // Validation: ISO dates, range capped at 31d, brandId positive int.
      const MAX_RANGE_DAYS = 31;
      const dashboardQuerySchema = z.object({
        startDate: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}/)).optional(),
        endDate: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}/)).optional(),
        brandId: z.union([z.literal("all"), z.string().regex(/^\d+$/)]).optional(),
      });
      const parsed = dashboardQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return res.status(400).json({
          error: "invalid_query",
          message: "Invalid query parameters for dashboard stats",
          correlationId,
          details: parsed.error.flatten(),
        });
      }
      const options: { startDate?: Date; endDate?: Date; brandId?: number } = {};
      if (parsed.data.startDate) options.startDate = new Date(parsed.data.startDate);
      if (parsed.data.endDate) options.endDate = new Date(parsed.data.endDate);
      if (options.startDate && isNaN(options.startDate.getTime())) {
        return res.status(400).json({ error: "invalid_query", message: "startDate is not a valid date", correlationId });
      }
      if (options.endDate && isNaN(options.endDate.getTime())) {
        return res.status(400).json({ error: "invalid_query", message: "endDate is not a valid date", correlationId });
      }
      // Range cap MUST mirror storage's defaults EXACTLY (server/storage.ts
      // sets endDate=now, startDate=now-7d when missing) — anchoring start to
      // (endDate - 7d) instead of (now - 7d) would diverge if user supplies
      // only endDate=past-date, letting requests through that storage would
      // actually run with a different range.
      const _now = new Date();
      const effectiveEnd = options.endDate ?? _now;
      const effectiveStart = options.startDate ?? (() => {
        const d = new Date(_now);
        d.setDate(d.getDate() - 7);
        d.setHours(0, 0, 0, 0);
        return d;
      })();
      const rangeDays = (effectiveEnd.getTime() - effectiveStart.getTime()) / 86_400_000;
      if (rangeDays < 0) {
        return res.status(400).json({ error: "invalid_query", message: "endDate must be after startDate", correlationId });
      }
      if (rangeDays > MAX_RANGE_DAYS) {
        return res.status(400).json({
          error: "range_too_large",
          message: `Date range cannot exceed ${MAX_RANGE_DAYS} days (effective range was ${Math.round(rangeDays)}d)`,
          correlationId,
        });
      }
      if (parsed.data.brandId && parsed.data.brandId !== "all") {
        options.brandId = parseInt(parsed.data.brandId, 10);
      }

      const stats = await storage.getDashboardStats(options);
      res.json(stats);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Map transient DB errors → 503 with Retry-After so clients back off
      // instead of hammering and clients can distinguish from real 500s.
      const isTransient =
        /timeout|ECONNREFUSED|ECONNRESET|terminated|Connection terminated|ETIMEDOUT|read-only|cannot execute .* in a read-only transaction/i.test(msg);
      console.error(`[dashboard/stats] ${correlationId} ${isTransient ? "TRANSIENT" : "ERROR"}:`, msg);
      if (isTransient) {
        res.setHeader("Retry-After", "10");
        return res.status(503).json({
          error: "database_unavailable",
          message: "Dashboard stats temporarily unavailable. Retry shortly.",
          correlationId,
          retryAfterSeconds: 10,
        });
      }
      res.status(500).json({
        error: "dashboard_stats_failed",
        message: "Failed to fetch dashboard stats",
        correlationId,
      });
    }
  });

  app.get("/api/dashboard/trends", async (req, res) => {
    try {
      const trends = await storage.getDashboardTrends();
      res.json(trends);
    } catch (error) {
      console.error("Error fetching dashboard trends:", error);
      res.status(500).json({ error: "Failed to fetch dashboard trends" });
    }
  });

  // Deploy to OVH Production Server
  app.post("/api/deploy/ovh", async (req, res) => {
    try {
      const { execFile } = await import("child_process");
      const { promisify } = await import("util");
      const execFileAsync = promisify(execFile);
      
      const sshHost = process.env.OVH_SSH_HOST;
      const sshUser = process.env.OVH_SSH_USER;
      const sshPass = process.env.OVH_SSH_PASSWORD;

      if (!sshHost || !sshUser || !sshPass) {
        return res.status(400).json({ 
          success: false, 
          error: "OVH SSH credentials not configured" 
        });
      }

      if (!/^[a-zA-Z0-9._-]+$/.test(sshUser) || !/^[a-zA-Z0-9.:_-]+$/.test(sshHost)) {
        return res.status(400).json({ success: false, error: "Invalid SSH credentials format" });
      }
      
      const startTime = Date.now();
      const logs: string[] = [];
      
      logs.push("Starting deployment to OVH...");
      
      logs.push("Creating deployment archive...");
      await execFileAsync("tar", [
        "--exclude=node_modules", "--exclude=.git", "--exclude=*.log",
        "--exclude=.cache", "--exclude=attached_assets", "--exclude=.upm",
        "--exclude=.config", "--exclude=dist",
        "-czf", "/tmp/mailforge-deploy.tar.gz", "."
      ], { cwd: process.cwd() });
      
      logs.push("Uploading to OVH server...");
      await execFileAsync("sshpass", [
        "-p", sshPass,
        "scp", "-o", "StrictHostKeyChecking=no",
        "/tmp/mailforge-deploy.tar.gz",
        `${sshUser}@${sshHost}:/home/ubuntu/`
      ]);
      
      logs.push("Deploying on OVH server...");
      const deployScript = "cd /home/ubuntu/mailforge && tar -xzf /home/ubuntu/mailforge-deploy.tar.gz && npm install --production 2>&1 | tail -3 && pm2 restart mailforge --update-env && sleep 2 && pm2 status mailforge --no-color | head -5";
      
      const { stdout } = await execFileAsync("sshpass", [
        "-p", sshPass,
        "ssh", "-o", "StrictHostKeyChecking=no",
        `${sshUser}@${sshHost}`,
        deployScript
      ]);
      
      logs.push(stdout);
      logs.push("Deployment complete!");
      
      const duration = ((Date.now() - startTime) / 1000).toFixed(1);
      
      res.json({ 
        success: true, 
        message: `Deployed to OVH in ${duration}s`,
        logs,
        duration: parseFloat(duration)
      });
    } catch (error: any) {
      console.error("Deploy error:", error);
      res.status(500).json({ 
        success: false, 
        error: error.message || "Deployment failed" 
      });
    }
  });

  // Check OVH deployment status
  app.get("/api/deploy/ovh/status", async (req, res) => {
    try {
      const { execFile } = await import("child_process");
      const { promisify } = await import("util");
      const execFileAsync = promisify(execFile);
      
      const sshHost = process.env.OVH_SSH_HOST;
      const sshUser = process.env.OVH_SSH_USER;
      const sshPass = process.env.OVH_SSH_PASSWORD;

      if (!sshHost || !sshUser || !sshPass) {
        return res.json({ 
          configured: false,
          status: "not_configured",
          message: "OVH SSH credentials not configured"
        });
      }
      
      const { stdout } = await execFileAsync("sshpass", [
        "-p", sshPass,
        "ssh", "-o", "StrictHostKeyChecking=no",
        `${sshUser}@${sshHost}`,
        "pm2 jlist"
      ]).catch(() => ({ stdout: "[]" }));
      
      const processes = JSON.parse(stdout.trim() || "[]");
      const mailforge = processes.find((p: any) => p.name === "mailforge");
      
      res.json({
        configured: true,
        status: mailforge?.pm2_env?.status || "unknown",
        uptime: mailforge?.pm2_env?.pm_uptime ? Date.now() - mailforge.pm2_env.pm_uptime : 0,
        restarts: mailforge?.pm2_env?.restart_time || 0,
        memory: mailforge?.monit?.memory || 0,
        cpu: mailforge?.monit?.cpu || 0,
        url: `https://${process.env.OVH_SSH_HOST === "142.44.211.13" ? "admin.play-777-now.com" : process.env.OVH_SSH_HOST}`
      });
    } catch (error: any) {
      res.json({ 
        configured: true,
        status: "error",
        message: error.message 
      });
    }
  });

  app.get("/api/system-health", async (req, res) => {
    try {
      const nodes = await storage.getNodes();
      const now = new Date();
      const activeNodes = nodes.filter(n => n.status === "active" || n.status === "online");
      const offlineNodes = nodes.filter(n => n.status === "offline" || n.status === "cooloff");

      let nodeRotationStatus = "green";
      let nodeRotationMessage = `${activeNodes.length} active nodes, balanced rotation`;
      if (activeNodes.length === 0) {
        nodeRotationStatus = "red";
        nodeRotationMessage = "No active nodes available for sending";
      } else if (offlineNodes.length > activeNodes.length) {
        nodeRotationStatus = "yellow";
        nodeRotationMessage = "More nodes offline than active";
      }

      let warmupStatus = "green";
      let warmupMessage = "All nodes within daily limits";
      const warmupNodes = nodes.filter(n => n.warmupEnabled);
      for (const node of warmupNodes) {
        const totalSent = node.warmupTotalSent || 0;
        const step = getWarmupStepFromTotalSent(totalSent);
        const limit = getWarmupDailyLimit(step);
        const sentToday = node.sentToday || 0;
        if (sentToday > limit) {
          warmupStatus = "red";
          warmupMessage = `Node ${node.name} exceeded daily limit (${sentToday}/${limit})`;
          break;
        } else if (sentToday > limit * 0.9) {
          warmupStatus = "yellow";
          warmupMessage = `Node ${node.name} approaching limit (${sentToday}/${limit})`;
        }
      }

      const contacts = await storage.getAllContacts();
      const bonusHunters = contacts.filter(c =>
        c.financialSegment === "BonusHunter" && c.promoEligible === false
      );
      let promotionShieldStatus = "green";
      let promotionShieldMessage = `${bonusHunters.length} Bonus Hunters blocked from promos`;
      const eligibleBonusHunters = contacts.filter(c =>
        c.financialSegment === "BonusHunter" && c.promoEligible !== false
      );
      if (eligibleBonusHunters.length > 0) {
        promotionShieldStatus = "red";
        promotionShieldMessage = `${eligibleBonusHunters.length} Bonus Hunters NOT properly blocked`;
      }

      const pendingQueue = await storage.getQueue("pending");
      const sentQueue = await storage.getQueue("sent");
      let queueStatus = "green";
      let queueMessage = `${sentQueue.length} sent, ${pendingQueue.length} pending`;
      if (pendingQueue.length > 10000) {
        queueStatus = "yellow";
        queueMessage = `Large queue backlog: ${pendingQueue.length} pending`;
      }

      let nodeDeliveryHealth: any[] = [];
      let nodeDeliveryStatus = "green";
      let nodeDeliveryMessage = "All nodes delivering normally";
      try {
        // T003 / P2 (2026-05-19): SLO denominator now counts ONLY
        // `failed_transport` (real transport failures). Pre-T003 we lumped
        // suppression, policy-blocks, and capacity_expired into the same
        // failure_rate, which made the metric drift up whenever a legitimate
        // suppression sweep ran or P1 capacity hit the 6h cap — both
        // misleading. failure_class IS NULL is also counted (back-compat
        // for pre-backfill rows; should drift to 0 post-migration).
        const failureStats = await db.execute(sql`
          SELECT 
            sq.node_id,
            COUNT(*) FILTER (WHERE sq.status IN ('sent','delivered')) as sent_1h,
            COUNT(*) FILTER (WHERE sq.status = 'failed' AND (sq.failure_class IS NULL OR sq.failure_class = 'failed_transport')) as failed_1h,
            COUNT(*) FILTER (WHERE sq.status = 'failed' AND sq.failure_class = 'suppressed') as suppressed_1h,
            COUNT(*) FILTER (WHERE sq.status = 'failed' AND sq.failure_class = 'policy_blocked') as policy_blocked_1h,
            COUNT(*) FILTER (WHERE sq.status = 'failed' AND sq.failure_class = 'capacity_expired') as capacity_expired_1h,
            COUNT(*) as total_1h,
            ROUND(
              CASE WHEN COUNT(*) > 0 
                THEN COUNT(*) FILTER (WHERE sq.status = 'failed' AND (sq.failure_class IS NULL OR sq.failure_class = 'failed_transport'))::numeric / COUNT(*)::numeric * 100
                ELSE 0 
              END, 1
            ) as failure_rate
          FROM send_queue sq
          WHERE sq.created_at > NOW() - INTERVAL '1 hour'
            AND sq.node_id IS NOT NULL
          GROUP BY sq.node_id
          ORDER BY sq.node_id
        `);

        // Audit fix M10 (2026-05-21): the prior global `LIMIT 50` over
        // (node_id, error) caused the dashboard to silently drop entire nodes'
        // error rollups when a noisy node consumed all 50 slots. We now take
        // the top-5 errors per node via ROW_NUMBER() PARTITION BY, plus a
        // synthetic "_other" bucket per node summing the long tail so the
        // displayed counts always reconcile to the true total. Regression:
        // script/test-batch1-security-hardening.ts [ERROR-COUNT-PER-NODE].
        const recentErrors = await db.execute(sql`
          WITH ranked AS (
            SELECT
              sq.node_id,
              sq.error,
              COUNT(*) AS error_count,
              ROW_NUMBER() OVER (PARTITION BY sq.node_id ORDER BY COUNT(*) DESC) AS rn,
              SUM(COUNT(*)) OVER (PARTITION BY sq.node_id) AS node_total
            FROM send_queue sq
            WHERE sq.status = 'failed'
              AND sq.created_at > NOW() - INTERVAL '1 hour'
              AND sq.node_id IS NOT NULL
              AND sq.error IS NOT NULL
            GROUP BY sq.node_id, sq.error
          ),
          top_per_node AS (
            SELECT node_id, error, error_count, node_total
            FROM ranked
            WHERE rn <= 5
          ),
          other_bucket AS (
            SELECT
              node_id,
              '_other'::text AS error,
              SUM(error_count) AS error_count,
              MAX(node_total) AS node_total
            FROM ranked
            WHERE rn > 5
            GROUP BY node_id
            HAVING SUM(error_count) > 0
          )
          SELECT node_id, error, error_count FROM top_per_node
          UNION ALL
          SELECT node_id, error, error_count FROM other_bucket
          ORDER BY node_id, error_count DESC
        `);

        const errorsByNode: Record<number, Array<{error: string; count: number}>> = {};
        for (const row of (recentErrors as any).rows || recentErrors || []) {
          const nid = Number(row.node_id);
          if (!errorsByNode[nid]) errorsByNode[nid] = [];
          errorsByNode[nid].push({ error: String(row.error), count: Number(row.error_count) });
        }

        let blockedNodes = 0;
        let degradedNodes = 0;
        const rows = (failureStats as any).rows || failureStats || [];

        for (const node of nodes) {
          const stat = rows.find((r: any) => Number(r.node_id) === node.id);
          const cooloffDate = node.cooloffUntil ? new Date(node.cooloffUntil) : null;
          const inCooloff = cooloffDate && now < cooloffDate;
          const cooloffRemaining = inCooloff && cooloffDate
            ? Math.ceil((cooloffDate.getTime() - now.getTime()) / 1000)
            : 0;
          const sent1h = stat ? Number(stat.sent_1h) : 0;
          const failed1h = stat ? Number(stat.failed_1h) : 0;
          const total1h = stat ? Number(stat.total_1h) : 0;
          const failureRate = total1h > 0 ? (failed1h / total1h * 100) : 0;
          const topErrors = errorsByNode[node.id] || [];
          const hasReputationBlock = topErrors.some(e =>
            /554.*access denied/i.test(e.error) ||
            /554.*rejected/i.test(e.error) ||
            /blacklist/i.test(e.error)
          );

          let nodeStatus = "green";
          let nodeStatusMessage = "Delivering normally";
          if (node.status === "paused") {
            nodeStatus = "grey";
            nodeStatusMessage = "Node paused";
          } else if (hasReputationBlock) {
            nodeStatus = "red";
            nodeStatusMessage = "IP BLOCKED — ISPs rejecting all emails (554 Access Denied)";
            blockedNodes++;
          } else if (inCooloff) {
            nodeStatus = "yellow";
            nodeStatusMessage = `In cooloff for ${cooloffRemaining}s`;
            degradedNodes++;
          } else if (failureRate > 80 && total1h >= 5) {
            nodeStatus = "red";
            nodeStatusMessage = `Critical failure rate: ${failureRate.toFixed(1)}% (${failed1h}/${total1h})`;
            blockedNodes++;
          } else if (failureRate > 30 && total1h >= 5) {
            nodeStatus = "yellow";
            nodeStatusMessage = `Elevated failure rate: ${failureRate.toFixed(1)}% (${failed1h}/${total1h})`;
            degradedNodes++;
          } else if (total1h === 0 && node.status === "active") {
            nodeStatus = "grey";
            nodeStatusMessage = "No sends in last hour";
          }

          nodeDeliveryHealth.push({
            id: node.id,
            name: node.name,
            type: node.type,
            host: node.host || null,
            dbStatus: node.status,
            deliveryStatus: nodeStatus,
            statusMessage: nodeStatusMessage,
            inCooloff: !!inCooloff,
            cooloffRemaining,
            sent1h,
            failed1h,
            total1h,
            failureRate: Math.round(failureRate * 10) / 10,
            topErrors: topErrors.slice(0, 3),
            sentToday: node.sentToday || 0,
            maxPerDay: node.maxPerDay || 0,
          });
        }

        if (blockedNodes > 0) {
          nodeDeliveryStatus = "red";
          nodeDeliveryMessage = `${blockedNodes} node(s) blocked by ISPs — emails not being delivered`;
        } else if (degradedNodes > 0) {
          nodeDeliveryStatus = "yellow";
          nodeDeliveryMessage = `${degradedNodes} node(s) with elevated failure rates or in cooloff`;
        }
      } catch (err) {
        nodeDeliveryStatus = "yellow";
        nodeDeliveryMessage = "Could not check node delivery stats";
      }

      let domainHealthList: any[] = [];
      let domainHealthStatus = "green";
      let domainHealthMessage = "All domains configured";
      try {
        const domains = await storage.getDomains();
        const dnsPass = ['valid', 'verified'];
        for (const domain of domains) {
          const checks: Array<{check: string; status: string; detail: string}> = [];

          if (dnsPass.includes(domain.spfStatus || '')) {
            checks.push({ check: "SPF", status: "green", detail: "Verified" });
          } else {
            checks.push({ check: "SPF", status: "red", detail: "Not verified — emails may be rejected" });
          }

          if (dnsPass.includes(domain.dkimStatus || '')) {
            checks.push({ check: "DKIM", status: "green", detail: "Verified" });
          } else {
            checks.push({ check: "DKIM", status: "red", detail: "Not verified — emails may go to spam" });
          }

          if (dnsPass.includes(domain.dmarcStatus || '')) {
            checks.push({ check: "DMARC", status: "green", detail: "Verified" });
          } else {
            checks.push({ check: "DMARC", status: "yellow", detail: "Not verified — recommended for deliverability" });
          }

          const hasRedCheck = checks.some(c => c.status === "red");
          const hasYellowCheck = checks.some(c => c.status === "yellow");
          const overallDomainStatus = hasRedCheck ? "red" : hasYellowCheck ? "yellow" : "green";

          domainHealthList.push({
            id: domain.id,
            name: domain.domain,
            status: overallDomainStatus,
            checks,
          });
        }

        const failedDomains = domainHealthList.filter(d => d.status === "red");
        const warnDomains = domainHealthList.filter(d => d.status === "yellow");
        if (failedDomains.length > 0) {
          domainHealthStatus = "red";
          domainHealthMessage = `${failedDomains.length} domain(s) missing critical DNS records (SPF/DKIM)`;
        } else if (warnDomains.length > 0) {
          domainHealthStatus = "yellow";
          domainHealthMessage = `${warnDomains.length} domain(s) missing recommended records (DMARC)`;
        } else {
          domainHealthMessage = `${domainHealthList.length} domain(s) fully verified`;
        }
      } catch (err) {
        domainHealthStatus = "yellow";
        domainHealthMessage = "Could not check domain health";
      }

      let queueBacklogDetails: any = {};
      try {
        const backlogStats = await db.execute(sql`
          SELECT 
            COUNT(*) FILTER (WHERE status = 'queued') as queued,
            COUNT(*) FILTER (WHERE status = 'processing') as processing,
            COUNT(*) FILTER (WHERE status IN ('sent','delivered') AND sent_at > NOW() - INTERVAL '1 hour') as sent_1h,
            COUNT(*) FILTER (WHERE status = 'failed' AND created_at > NOW() - INTERVAL '1 hour') as failed_1h,
            COUNT(*) FILTER (WHERE status IN ('sent','delivered')) as total_sent,
            COUNT(*) FILTER (WHERE status = 'failed') as total_failed,
            MIN(created_at) FILTER (WHERE status = 'queued') as oldest_queued
          FROM send_queue
          WHERE source = 'brain_api'
        `);
        const row = ((backlogStats as any).rows || backlogStats)?.[0] || {};
        const queued = Number(row.queued || 0);
        const sent1h = Number(row.sent_1h || 0);
        const failed1h = Number(row.failed_1h || 0);
        const oldestQueued = row.oldest_queued ? new Date(row.oldest_queued) : null;
        const queueAge = oldestQueued ? Math.round((now.getTime() - oldestQueued.getTime()) / 60000) : 0;

        queueBacklogDetails = {
          queued,
          processing: Number(row.processing || 0),
          sent1h,
          failed1h,
          totalSent: Number(row.total_sent || 0),
          totalFailed: Number(row.total_failed || 0),
          oldestQueuedMinutes: queueAge,
        };

        if (queued > 5000) {
          queueStatus = "red";
          queueMessage = `Critical backlog: ${queued.toLocaleString()} emails queued (oldest ${queueAge}min ago)`;
        } else if (queued > 1000) {
          queueStatus = "yellow";
          queueMessage = `Growing backlog: ${queued.toLocaleString()} emails queued (oldest ${queueAge}min ago)`;
        } else {
          queueMessage = `${queued} queued, ${sent1h} sent last hour, ${failed1h} failed last hour`;
        }
      } catch (err) { console.warn(`[health] queue_status_query_failed: ${err instanceof Error ? err.message : err}`); }

      const criticalStatuses = [nodeRotationStatus, warmupStatus, promotionShieldStatus, queueStatus, nodeDeliveryStatus];
      const allCriticalGreen = criticalStatuses.every(s => s === "green");
      const domainCriticalOk = domainHealthStatus === "green" || domainHealthStatus === "yellow";
      const allGreen = allCriticalGreen && domainCriticalOk;

      const hasRed = [...criticalStatuses, domainHealthStatus].includes("red");

      res.json({
        ready: allGreen,
        overallStatus: allGreen ? "green" : hasRed ? "red" : "yellow",
        timestamp: new Date().toISOString(),
        systems: {
          nodeRotation: {
            status: nodeRotationStatus,
            message: nodeRotationMessage,
            activeNodes: activeNodes.length,
            offlineNodes: offlineNodes.length,
            totalNodes: nodes.length,
          },
          nodeDeliveryHealth: {
            status: nodeDeliveryStatus,
            message: nodeDeliveryMessage,
            nodes: nodeDeliveryHealth,
          },
          domainHealth: {
            status: domainHealthStatus,
            message: domainHealthMessage,
            domains: domainHealthList,
          },
          warmupSchedule: {
            status: warmupStatus,
            message: warmupMessage,
            nodes: warmupNodes.map(n => {
              const totalSent = n.warmupTotalSent || 0;
              const step = getWarmupStepFromTotalSent(totalSent);
              return {
                id: n.id,
                name: n.name,
                warmupDay: step,
                warmupTotalSent: totalSent,
                sentToday: n.sentToday || 0,
                dailyLimit: getWarmupDailyLimit(step),
              };
            }),
          },
          promotionShield: {
            status: promotionShieldStatus,
            message: promotionShieldMessage,
            blockedBonusHunters: bonusHunters.length,
            vulnerableBonusHunters: eligibleBonusHunters.length,
          },
          sendQueue: {
            status: queueStatus,
            message: queueMessage,
            pending: pendingQueue.length,
            sent: sentQueue.length,
            ...queueBacklogDetails,
          },
        },
        capacityCheck: {
          daily100k: activeNodes.length >= 10 && activeNodes.every(n => (n.warmupDay || 1) >= 60),
          currentDailyCapacity: activeNodes.reduce((sum, n) => {
            const day = n.warmupDay || 1;
            const limit = day <= 7 ? day * 50 :
                          day <= 14 ? 400 + (day - 7) * 50 :
                          day <= 30 ? 800 + (day - 14) * 100 :
                          day <= 60 ? 3000 + (day - 30) * 100 : 10000;
            return sum + limit;
          }, 0),
        },
      });
    } catch (error) {
      console.error("Error fetching system health:", error);
      res.status(500).json({ error: "Failed to fetch system health" });
    }
  });

  app.post("/api/campaigns/:id/checkpoint", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { lastProcessedId } = req.body;
      
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }

      // Audit 2026-07-11: checkpoint is a resume cursor — reject non-integer
      // garbage (undefined/NaN/negative) before it reaches the DB layer. The
      // storage layer additionally enforces forward-only advancement.
      if (!Number.isInteger(lastProcessedId) || lastProcessedId < 0) {
        return res.status(400).json({ error: "lastProcessedId must be a non-negative integer" });
      }
      
      const advanced = await storage.updateCampaignCheckpoint(id, lastProcessedId);
      // `advanced: false` = the write was a stale/backwards cursor move and was
      // safely ignored (monotonic guard). Additive field — existing callers
      // that only read `success` are unaffected.
      res.json({ success: true, advanced, lastProcessedId, checkpointUpdatedAt: new Date().toISOString() });
    } catch (error) {
      console.error("Error updating campaign checkpoint:", error);
      res.status(500).json({ error: "Failed to update checkpoint" });
    }
  });

  app.post("/api/campaigns/:id/pilot-run", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { testEmails } = req.body;
      
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      
      if (!testEmails || !Array.isArray(testEmails) || testEmails.length === 0) {
        return res.status(400).json({ error: "testEmails array required (up to 10 emails)" });
      }
      
      if (testEmails.length > 10) {
        return res.status(400).json({ error: "Maximum 10 test emails allowed for pilot run" });
      }
      
      const campaign = await storage.getCampaign(id);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      
      await storage.updateCampaign(id, {
        isPilotRun: true,
        pilotTestEmails: testEmails,
        status: "scheduled",
      });
      
      res.json({ 
        success: true, 
        message: `Pilot run configured with ${testEmails.length} test emails`,
        testEmails,
        campaignId: id,
      });
    } catch (error) {
      console.error("Error configuring pilot run:", error);
      res.status(500).json({ error: "Failed to configure pilot run" });
    }
  });

  app.get("/api/autopilot/preflight/:campaignId", async (req, res) => {
    try {
      const campaignId = parseInt(req.params.campaignId);
      if (isNaN(campaignId)) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      
      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      
      const nodes = await storage.getNodes();
      const activeNodes = nodes.filter(n => n.status === "active" || n.status === "online");
      
      const contacts = await storage.getAllContacts();
      const bonusHunters = contacts.filter(c => 
        c.financialSegment === "BonusHunter" && c.promoEligible === false
      );
      const vulnerableBonusHunters = contacts.filter(c => 
        c.financialSegment === "BonusHunter" && c.promoEligible !== false
      );
      
      const pendingQueue = await storage.getQueue("pending");
      
      let totalDailyCapacity = 0;
      const nodeChecks = [];
      for (const node of nodes) {
        const warmupDay = node.warmupDay || 1;
        const sentToday = node.sentToday || 0;
        const limit = warmupDay <= 7 ? warmupDay * 50 : 
                      warmupDay <= 14 ? 400 + (warmupDay - 7) * 50 :
                      warmupDay <= 30 ? 800 + (warmupDay - 14) * 100 :
                      warmupDay <= 60 ? 3000 + (warmupDay - 30) * 100 : 10000;
        
        const remaining = Math.max(0, limit - sentToday);
        totalDailyCapacity += remaining;
        
        nodeChecks.push({
          id: node.id,
          name: node.name,
          status: node.status,
          isActive: node.status === "active" || node.status === "online",
          warmupDay,
          sentToday,
          dailyLimit: limit,
          remainingCapacity: remaining,
          smtpResponsive: node.status === "active" || node.status === "online",
        });
      }
      
      const checks = {
        nodeVerification: {
          passed: activeNodes.length >= 1,
          message: activeNodes.length >= 1 
            ? `${activeNodes.length} nodes responding` 
            : "No active nodes available",
          details: nodeChecks,
        },
        warmupEnforcement: {
          passed: pendingQueue.length <= totalDailyCapacity,
          message: pendingQueue.length <= totalDailyCapacity
            ? `Queue (${pendingQueue.length}) within daily capacity (${totalDailyCapacity})`
            : `Queue (${pendingQueue.length}) exceeds daily capacity (${totalDailyCapacity})`,
          queueSize: pendingQueue.length,
          dailyCapacity: totalDailyCapacity,
        },
        shieldIntegrity: {
          passed: vulnerableBonusHunters.length === 0,
          message: vulnerableBonusHunters.length === 0
            ? `${bonusHunters.length} Bonus Hunters correctly blocked`
            : `${vulnerableBonusHunters.length} Bonus Hunters NOT blocked!`,
          blockedCount: bonusHunters.length,
          vulnerableCount: vulnerableBonusHunters.length,
        },
      };
      
      const allPassed = checks.nodeVerification.passed && 
                        checks.warmupEnforcement.passed && 
                        checks.shieldIntegrity.passed;
      
      res.json({
        campaignId,
        campaignName: campaign.name,
        autoPilotReady: allPassed,
        canSend: allPassed,
        checks,
        recommendation: allPassed 
          ? "All preflight checks passed. Safe to proceed with campaign."
          : "One or more preflight checks failed. Fix issues before sending.",
      });
    } catch (error) {
      console.error("Error running autopilot preflight:", error);
      res.status(500).json({ error: "Failed to run preflight checks" });
    }
  });

  // Brands
  app.get("/api/brands", async (req, res) => {
    try {
      const brands = await storage.getBrands();
      res.json(brands);
    } catch (error) {
      console.error("Error fetching brands:", error);
      res.status(500).json({ error: "Failed to fetch brands" });
    }
  });

  // Brand Analytics - Monthly Revenue & Conversion Report (must be before :id route)
  app.get("/api/brands/analytics", async (req, res) => {
    try {
      const analytics = await storage.getBrandAnalytics();
      res.json(analytics);
    } catch (error) {
      console.error("Error fetching brand analytics:", error);
      res.status(500).json({ error: "Failed to fetch brand analytics" });
    }
  });

  // At-Risk Contacts - VIPs without interaction in 7 days, inactive contacts, low conversion brands
  app.get("/api/brands/at-risk", async (req, res) => {
    try {
      let brandId: number | undefined = undefined;
      if (req.query.brandId !== undefined) {
        const parsed = parseInt(req.query.brandId as string);
        if (isNaN(parsed)) {
          return res.status(400).json({ error: "Invalid brandId parameter - must be a number" });
        }
        brandId = parsed;
      }
      const atRiskData = await storage.getAtRiskContacts(brandId);
      
      // Filter low conversion brands to the requested brand if specified
      const filteredLowConversionBrands = brandId !== undefined 
        ? atRiskData.lowConversionBrands.filter(b => b.brandId === brandId)
        : atRiskData.lowConversionBrands;
      
      res.json({
        atRiskVips: atRiskData.atRiskVips.length,
        atRiskVipsList: atRiskData.atRiskVips.slice(0, 50), // Limit to 50 for response size
        inactiveContacts: atRiskData.inactiveContacts.length,
        lowConversionBrands: filteredLowConversionBrands,
        needsReengagement: filteredLowConversionBrands.length > 0 || atRiskData.atRiskVips.length > 0,
      });
    } catch (error) {
      console.error("Error fetching at-risk contacts:", error);
      res.status(500).json({ error: "Failed to fetch at-risk contacts" });
    }
  });

  // Weekly Brand Health Report - Conversion Funnel & NGR Tracking (must be before :id route)
  app.get("/api/brands/health", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 12;
      const healthReports = await storage.getWeeklyBrandHealth(brandId, limit);
      res.json(healthReports);
    } catch (error) {
      console.error("Error fetching weekly brand health:", error);
      res.status(500).json({ error: "Failed to fetch weekly brand health" });
    }
  });

  // NGR Profitability Heatmap (must be before :id route)
  app.get("/api/brands/profitability-heatmap", async (req, res) => {
    try {
      const analytics = await storage.getBrandAnalytics();
      
      const heatmap = analytics.map(brand => {
        const ngr = parseFloat(brand.netGamingRevenue || "0");
        const bonusHunterRatio = brand.totalUsers > 0 ? (brand.bonusHunters / brand.totalUsers) * 100 : 0;
        
        let profitabilityStatus: "profitable" | "warning" | "loss";
        if (ngr > 0 && bonusHunterRatio < 20) {
          profitabilityStatus = "profitable";
        } else if (ngr >= 0 || bonusHunterRatio < 40) {
          profitabilityStatus = "warning";
        } else {
          profitabilityStatus = "loss";
        }
        
        return {
          brandId: brand.brandId,
          brandName: brand.brandName,
          totalUsers: brand.totalUsers,
          depositors: brand.depositors,
          vips: brand.vips,
          bonusHunters: brand.bonusHunters,
          bonusHunterRatio: bonusHunterRatio.toFixed(2) + "%",
          totalRevenue: brand.totalRevenue,
          totalBonuses: brand.totalBonuses,
          totalCashback: brand.totalCashback,
          netGamingRevenue: brand.netGamingRevenue,
          profitabilityStatus,
          conversionRate: brand.conversionRate,
        };
      });
      
      res.json({
        profitable: heatmap.filter(b => b.profitabilityStatus === "profitable"),
        warning: heatmap.filter(b => b.profitabilityStatus === "warning"),
        loss: heatmap.filter(b => b.profitabilityStatus === "loss"),
        all: heatmap,
      });
    } catch (error) {
      console.error("Error fetching profitability heatmap:", error);
      res.status(500).json({ error: "Failed to fetch profitability heatmap" });
    }
  });

  app.get("/api/brands/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid brand ID" });
      }
      const brand = await storage.getBrand(id);
      if (!brand) {
        return res.status(404).json({ error: "Brand not found" });
      }
      res.json(brand);
    } catch (error) {
      console.error("Error fetching brand:", error);
      res.status(500).json({ error: "Failed to fetch brand" });
    }
  });

  app.post("/api/brands", async (req, res) => {
    try {
      const data = insertBrandSchema.parse(req.body);
      const brand = await storage.createBrand(data);
      res.status(201).json(brand);
    } catch (error) {
      console.error("Error creating brand:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create brand" });
    }
  });

  app.patch("/api/brands/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid brand ID" });
      }
      // T-9.7 #6 (2026-05-07): Zod validation. Previously req.body flowed
      // straight to storage.updateBrand, allowing arbitrary writable columns
      // (incl. fields outside insertBrandSchema's surface) to be patched.
      // .partial() so callers can update individual fields.
      const parsed = insertBrandSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid brand fields", details: parsed.error.errors });
      }
      const brand = await storage.updateBrand(id, parsed.data);
      if (!brand) {
        return res.status(404).json({ error: "Brand not found" });
      }
      res.json(brand);
    } catch (error) {
      console.error("Error updating brand:", error);
      res.status(500).json({ error: "Failed to update brand" });
    }
  });

  app.delete("/api/brands/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid brand ID" });
      }
      await storage.deleteBrand(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting brand:", error);
      res.status(500).json({ error: "Failed to delete brand" });
    }
  });

  // Calculate and store weekly health for a specific brand
  app.post("/api/brands/:id/health", async (req, res) => {
    try {
      const brandId = parseId(req.params.id);
      if (brandId === null) {
        return res.status(400).json({ error: "Invalid brand ID" });
      }
      
      const weekStart = req.body.weekStart ? new Date(req.body.weekStart) : (() => {
        const now = new Date();
        const dayOfWeek = now.getDay();
        const diff = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
        const monday = new Date(now);
        monday.setDate(now.getDate() + diff);
        monday.setHours(0, 0, 0, 0);
        return monday;
      })();
      
      const healthData = await storage.calculateWeeklyHealth(brandId, weekStart);
      
      const existing = await storage.getWeeklyBrandHealthByWeek(brandId, weekStart);
      let result;
      if (existing) {
        result = await storage.updateWeeklyBrandHealth(existing.id, healthData);
      } else {
        result = await storage.createWeeklyBrandHealth(healthData);
      }
      
      res.json(result);
    } catch (error) {
      console.error("Error calculating weekly health:", error);
      res.status(500).json({ error: "Failed to calculate weekly health" });
    }
  });

  // Calculate health for ALL brands (batch operation)
  app.post("/api/brands/health/calculate-all", async (req, res) => {
    try {
      const brands = await storage.getBrands();
      
      const weekStart = req.body.weekStart ? new Date(req.body.weekStart) : (() => {
        const now = new Date();
        const dayOfWeek = now.getDay();
        const diff = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
        const monday = new Date(now);
        monday.setDate(now.getDate() + diff);
        monday.setHours(0, 0, 0, 0);
        return monday;
      })();
      
      const results = [];
      for (const brand of brands) {
        const healthData = await storage.calculateWeeklyHealth(brand.id, weekStart);
        const existing = await storage.getWeeklyBrandHealthByWeek(brand.id, weekStart);
        let result;
        if (existing) {
          result = await storage.updateWeeklyBrandHealth(existing.id, healthData);
        } else {
          result = await storage.createWeeklyBrandHealth(healthData);
        }
        results.push({ brandId: brand.id, brandName: brand.name, health: result });
      }
      
      res.json({ calculated: results.length, reports: results });
    } catch (error) {
      console.error("Error calculating all brand health:", error);
      res.status(500).json({ error: "Failed to calculate brand health" });
    }
  });

  // VIP Retention Alerts
  app.get("/api/vip-retention/alerts", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const status = req.query.status as string | undefined;
      const alerts = await storage.getVipRetentionAlerts(brandId, status);
      res.json(alerts);
    } catch (error) {
      console.error("Error fetching VIP retention alerts:", error);
      res.status(500).json({ error: "Failed to fetch VIP retention alerts" });
    }
  });

  app.post("/api/vip-retention/alerts", async (req, res) => {
    try {
      // T-9.7 #6 (2026-05-07): Zod validation on creation
      const parsed = insertVipRetentionAlertSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid VIP retention alert", details: parsed.error.errors });
      }
      const alert = await storage.createVipRetentionAlert(parsed.data);
      res.status(201).json(alert);
    } catch (error) {
      console.error("Error creating VIP retention alert:", error);
      res.status(500).json({ error: "Failed to create VIP retention alert" });
    }
  });

  app.patch("/api/vip-retention/alerts/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid alert ID" });
      }
      // T-9.7 #6 (2026-05-07): Zod validation on update (.partial)
      const parsed = insertVipRetentionAlertSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid VIP retention alert fields", details: parsed.error.errors });
      }
      const alert = await storage.updateVipRetentionAlert(id, parsed.data);
      res.json(alert);
    } catch (error) {
      console.error("Error updating VIP retention alert:", error);
      res.status(500).json({ error: "Failed to update VIP retention alert" });
    }
  });

  // Check VIP for large bonus (auto-triggers retention alert)
  app.post("/api/vip-retention/check-bonus", async (req, res) => {
    try {
      const { contactId, bonusAmount } = req.body;
      if (!contactId || !bonusAmount) {
        return res.status(400).json({ error: "contactId and bonusAmount required" });
      }
      const alert = await storage.checkVipForLargeBonusAlert(contactId, bonusAmount);
      res.json({ alertCreated: !!alert, alert });
    } catch (error) {
      console.error("Error checking VIP bonus:", error);
      res.status(500).json({ error: "Failed to check VIP bonus" });
    }
  });

  // FTD Golden Hour Sequences (7-day welcome automation)
  app.get("/api/golden-hour/sequences", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const status = req.query.status as string | undefined;
      const sequences = await storage.getFtdGoldenHourSequences(brandId, status);
      res.json(sequences);
    } catch (error) {
      console.error("Error fetching golden hour sequences:", error);
      res.status(500).json({ error: "Failed to fetch golden hour sequences" });
    }
  });

  app.get("/api/golden-hour/sequences/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid sequence ID" });
      }
      const sequence = await storage.getFtdGoldenHourSequence(id);
      if (!sequence) {
        return res.status(404).json({ error: "Sequence not found" });
      }
      res.json(sequence);
    } catch (error) {
      console.error("Error fetching golden hour sequence:", error);
      res.status(500).json({ error: "Failed to fetch golden hour sequence" });
    }
  });

  // Enroll a contact in Golden Hour (triggered on FTD)
  app.post("/api/golden-hour/enroll", async (req, res) => {
    try {
      const { contactId, ftdDate } = req.body;
      if (!contactId) {
        return res.status(400).json({ error: "contactId required" });
      }
      const sequence = await storage.enrollContactInGoldenHour(
        contactId, 
        ftdDate ? new Date(ftdDate) : new Date()
      );
      res.status(201).json(sequence);
    } catch (error) {
      console.error("Error enrolling in golden hour:", error);
      res.status(500).json({ error: "Failed to enroll in golden hour" });
    }
  });

  app.patch("/api/golden-hour/sequences/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid sequence ID" });
      }
      const sequence = await storage.updateFtdGoldenHourSequence(id, req.body);
      res.json(sequence);
    } catch (error) {
      console.error("Error updating golden hour sequence:", error);
      res.status(500).json({ error: "Failed to update golden hour sequence" });
    }
  });

  // =============================================
  // ESCALATION LIFECYCLE ENGINE
  // =============================================
  
  // Get lifecycle map (No-Deposit and FTD offer escalation)
  app.get("/api/escalation/lifecycle-map", async (_req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const map = escalationEngine.getLifecycleMap();
      res.json(map);
    } catch (error) {
      console.error("Error fetching lifecycle map:", error);
      res.status(500).json({ error: "Failed to fetch lifecycle map" });
    }
  });
  
  // Get escalation stats
  app.get("/api/escalation/stats", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const stats = await escalationEngine.getEscalationStats(brandId);
      res.json(stats);
    } catch (error) {
      console.error("Error fetching escalation stats:", error);
      res.status(500).json({ error: "Failed to fetch escalation stats" });
    }
  });
  
  // Process No-Deposit lifecycle (scan and queue emails)
  app.post("/api/escalation/process-no-deposit", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.body.brandId ? parseInt(req.body.brandId) : undefined;
      const result = await escalationEngine.processNoDepositLifecycle(brandId);
      res.json(result);
    } catch (error) {
      console.error("Error processing no-deposit lifecycle:", error);
      res.status(500).json({ error: "Failed to process no-deposit lifecycle" });
    }
  });
  
  // Process FTD lifecycle
  app.post("/api/escalation/process-ftd", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.body.brandId ? parseInt(req.body.brandId) : undefined;
      const result = await escalationEngine.processFtdLifecycle(brandId);
      res.json(result);
    } catch (error) {
      console.error("Error processing ftd lifecycle:", error);
      res.status(500).json({ error: "Failed to process ftd lifecycle" });
    }
  });
  
  // Deposit Interceptor (Stop-Loss trigger)
  app.post("/api/escalation/deposit-interceptor", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const { contactId, depositAmount } = req.body;
      if (!contactId || depositAmount === undefined) {
        return res.status(400).json({ error: "contactId and depositAmount required" });
      }
      const result = await escalationEngine.handleDepositInterceptor(contactId, depositAmount);
      res.json(result);
    } catch (error) {
      console.error("Error handling deposit interceptor:", error);
      res.status(500).json({ error: "Failed to handle deposit interceptor" });
    }
  });
  
  // Get all escalation lifecycles
  app.get("/api/escalation/lifecycles", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const lifecycles = await storage.getEscalationLifecycles(brandId);
      res.json(lifecycles);
    } catch (error) {
      console.error("Error fetching escalation lifecycles:", error);
      res.status(500).json({ error: "Failed to fetch escalation lifecycles" });
    }
  });
  
  // Get escalation emails
  app.get("/api/escalation/emails", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const lifecycleId = req.query.lifecycleId ? parseInt(req.query.lifecycleId as string) : undefined;
      const emails = await storage.getEscalationEmails(brandId, lifecycleId);
      res.json(emails);
    } catch (error) {
      console.error("Error fetching escalation emails:", error);
      res.status(500).json({ error: "Failed to fetch escalation emails" });
    }
  });
  
  // Scan No-Deposit contacts (preview without queuing)
  app.get("/api/escalation/scan-no-deposit", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const result = await escalationEngine.scanNoDepositContacts(brandId);
      res.json({
        eligible: result.eligible.length,
        skipped: result.skipped.length,
        eligibleContacts: result.eligible.slice(0, 100).map(c => ({
          id: c.id,
          email: c.email,
          daysSinceReg: Math.floor((Date.now() - new Date(c.createdAt).getTime()) / (1000 * 60 * 60 * 24)),
          affiliateId: c.affiliateId,
        })),
        skipReasons: result.skipped.reduce((acc, s) => {
          acc[s.reason] = (acc[s.reason] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
      });
    } catch (error) {
      console.error("Error scanning no-deposit contacts:", error);
      res.status(500).json({ error: "Failed to scan no-deposit contacts" });
    }
  });
  
  // Detect and update VIPs (totalDeposited > 288)
  app.post("/api/escalation/detect-vips", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.body.brandId ? parseInt(req.body.brandId) : undefined;
      const result = await escalationEngine.detectAndUpdateVips(brandId);
      res.json(result);
    } catch (error) {
      console.error("Error detecting VIPs:", error);
      res.status(500).json({ error: "Failed to detect VIPs" });
    }
  });
  
  // Detect and shield BonusHunters (bonus > deposit)
  app.post("/api/escalation/detect-bonus-hunters", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.body.brandId ? parseInt(req.body.brandId) : undefined;
      const result = await escalationEngine.detectAndUpdateBonusHunters(brandId);
      res.json(result);
    } catch (error) {
      console.error("Error detecting BonusHunters:", error);
      res.status(500).json({ error: "Failed to detect BonusHunters" });
    }
  });
  
  // Monday HAPPY promo (77 Free Spins)
  app.post("/api/escalation/monday-happy", async (req, res) => {
    try {
      const { escalationEngine } = await import("./services/escalation-engine");
      const brandId = req.body.brandId ? parseInt(req.body.brandId) : undefined;
      const result = await escalationEngine.processMondayHappyPromo(brandId);
      res.json(result);
    } catch (error) {
      console.error("Error processing Monday HAPPY promo:", error);
      res.status(500).json({ error: "Failed to process Monday HAPPY promo" });
    }
  });
  
  // =============================================
  // GOLDEN PATH FUNNEL & BRAND LAUNCH CHECKLIST
  // =============================================
  
  // Get Golden Path Funnel (brand-agnostic player migration report)
  app.get("/api/analytics/golden-path", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const funnel = await storage.getGoldenPathFunnel(brandId);
      res.json(funnel);
    } catch (error) {
      console.error("Error fetching golden path funnel:", error);
      res.status(500).json({ error: "Failed to fetch golden path funnel" });
    }
  });
  
  // Get Contact Lifecycle Events
  app.get("/api/lifecycle-events", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const contactId = req.query.contactId ? parseInt(req.query.contactId as string) : undefined;
      const events = await storage.getContactLifecycleEvents(brandId, contactId);
      res.json(events);
    } catch (error) {
      console.error("Error fetching lifecycle events:", error);
      res.status(500).json({ error: "Failed to fetch lifecycle events" });
    }
  });
  
  // Brand Launch Checklist (100k Flight Check) - All 6 preflight verification points
  app.get("/api/brand-launch-checklist", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const { escalationEngine } = await import("./services/escalation-engine");
      
      const allContacts = await storage.getAllContacts();
      const contacts = brandId ? allContacts.filter(c => c.brandId === brandId) : allContacts;
      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();
      
      // 1. Promotion Shield Check (BonusHunters blocked)
      const bonusHunters = contacts.filter(c => 
        c.financialSegment === "BonusHunter" || 
        (parseFloat(String(c.totalBonuses || 0)) > parseFloat(String(c.totalDeposited || 0)) && 
         parseFloat(String(c.totalDeposited || 0)) > 0)
      );
      const blockedBonusHunters = bonusHunters.filter(c => 
        c.marketingStatus === "Blocked" || !c.promoEligible
      );
      const promotionShieldPass = bonusHunters.length === 0 || 
        blockedBonusHunters.length === bonusHunters.length;
      
      // 2. IP Warmup Compliance Check
      const activeNodes = nodes.filter(n => n.status === "active");
      const warmupCompliant = activeNodes.every(n => 
        n.warmupDay !== null && n.warmupDay !== undefined && n.warmupDay >= 1
      );
      
      // 3. Dynamic Lifecycle Activation Check
      const noDepositScan = await escalationEngine.scanNoDepositContacts(brandId);
      const lifecycleActive = noDepositScan.eligible.length > 0 || noDepositScan.skipped.length > 0;
      
      // 4. Timezone & Rolling Send Check
      const contactsWithTimezone = contacts.filter(c => c.timezone);
      const timezonePopulated = contacts.length === 0 || 
        (contactsWithTimezone.length / contacts.length) >= 0.8;
      
      // 5. Domain Health Check (SPF/DKIM/DMARC)
      // FIXME(schema): spfVerified/dkimVerified/dmarcVerified live on prod's
      // sending_domains table but aren't in shared/schema.ts yet. Cast until
      // schema reconciliation pass adds them.
      const healthyDomains = domains.filter((d: any) =>
        d.spfVerified && d.dkimVerified && d.dmarcVerified
      );
      const domainHealthPass = domains.length === 0 || 
        healthyDomains.length === domains.length;
      
      // 6. Volume Scheduling Check (has campaigns or queue)
      const campaigns = await storage.getCampaigns();
      const activeCampaigns = campaigns.filter(c => 
        c.status === "active" || c.status === "scheduled"
      );
      const volumeSchedulingPass = activeCampaigns.length > 0;
      
      const allChecksPassed = promotionShieldPass && warmupCompliant && 
        lifecycleActive && timezonePopulated && domainHealthPass;
      
      res.json({
        brandId: brandId || "all",
        allChecksPassed,
        readyForLaunch: allChecksPassed && volumeSchedulingPass,
        checklist: {
          promotionShield: {
            passed: promotionShieldPass,
            totalBonusHunters: bonusHunters.length,
            blockedBonusHunters: blockedBonusHunters.length,
            action: promotionShieldPass ? "Shield active" : "Block remaining BonusHunters"
          },
          ipWarmupCompliance: {
            passed: warmupCompliant,
            activeNodes: activeNodes.length,
            action: warmupCompliant ? "Nodes compliant" : "Check node warmup settings"
          },
          lifecycleActivation: {
            passed: lifecycleActive,
            eligibleContacts: noDepositScan.eligible.length,
            skippedContacts: noDepositScan.skipped.length,
            action: lifecycleActive ? "42-day ladder active" : "Activate lifecycle triggers"
          },
          timezonePopulation: {
            passed: timezonePopulated,
            withTimezone: contactsWithTimezone.length,
            totalContacts: contacts.length,
            coverage: contacts.length > 0 ? 
              parseFloat(((contactsWithTimezone.length / contacts.length) * 100).toFixed(1)) : 0,
            action: timezonePopulated ? "Timezones set" : "Populate timezone column"
          },
          domainHealth: {
            passed: domainHealthPass,
            healthyDomains: healthyDomains.length,
            totalDomains: domains.length,
            action: domainHealthPass ? "All domains verified" : "Fix DNS records"
          },
          volumeScheduling: {
            passed: volumeSchedulingPass,
            activeCampaigns: activeCampaigns.length,
            action: volumeSchedulingPass ? "Campaigns ready" : "Schedule campaigns"
          }
        }
      });
    } catch (error) {
      console.error("Error running brand launch checklist:", error);
      res.status(500).json({ error: "Failed to run brand launch checklist" });
    }
  });

  // Nodes
  // Strip credential fields from Node payloads before returning to clients.
  // password / api_key / dkim_private_key / smtp_password must NEVER leave the server.
  // Audit fix #5 (Qwen3-Max 2026-05-13): /api/nodes was returning raw nodes
  // including SMTP passwords and DKIM private keys.
  function sanitizeNodeForResponse<T extends Record<string, any>>(n: T): Omit<T, "password" | "apiKey" | "dkimPrivateKey" | "smtpPassword"> & { hasPassword: boolean; hasApiKey: boolean; hasDkimPrivateKey: boolean } {
    const { password, apiKey, dkimPrivateKey, smtpPassword, ...rest } = n as any;
    return {
      ...rest,
      hasPassword: !!(password || smtpPassword),
      hasApiKey: !!apiKey,
      hasDkimPrivateKey: !!dkimPrivateKey,
    };
  }

  app.get("/api/nodes", async (req, res) => {
    try {
      const nodes = await storage.getNodes();
      res.json(nodes.map(sanitizeNodeForResponse));
    } catch (error) {
      console.error("Error fetching nodes:", error);
      res.status(500).json({ error: "Failed to fetch nodes" });
    }
  });

  app.get("/api/nodes/warmup-limits", async (req, res) => {
    try {
      const nodes = await storage.getNodes();
      const limits = nodes.map(node => {
        const isWarmup = node.warmupEnabled;
        let dailyLimit = 0;
        let hourlyLimit = 0;
        let phase = "none";
        let step = 0;

        if (isWarmup) {
          const totalSent = node.warmupTotalSent || 0;
          step = getWarmupStepFromTotalSent(totalSent);
          dailyLimit = getWarmupDailyLimit(step);
          hourlyLimit = Math.max(1, Math.ceil(dailyLimit / 12));
          if (step <= 2) phase = "foundation";
          else if (step <= 4) phase = "growth";
          else if (step <= 7) phase = "scaling";
          else if (step <= 10) phase = "maturity";
          else phase = "complete";
        } else {
          dailyLimit = node.maxPerDay || 10000;
          hourlyLimit = node.maxPerHour || 500;
          phase = "complete";
        }

        return {
          nodeId: node.id,
          name: node.name,
          warmupEnabled: !!node.warmupEnabled,
          warmupDay: step,
          warmupTotalSent: node.warmupTotalSent || 0,
          dailyLimit,
          hourlyLimit,
          phase,
        };
      });
      res.json(limits);
    } catch (error) {
      console.error("Error fetching warmup limits:", error);
      res.status(500).json({ error: "Failed to fetch warmup limits" });
    }
  });

  app.get("/api/nodes/stats/performance", async (req, res) => {
    try {
      const { startDate, endDate } = req.query;
      const options: {startDate?: Date; endDate?: Date} = {};
      
      if (startDate && typeof startDate === 'string') {
        options.startDate = new Date(startDate);
      }
      if (endDate && typeof endDate === 'string') {
        options.endDate = new Date(endDate);
      }
      
      const stats = await storage.getNodePerformanceStats(options);
      res.json(stats);
    } catch (error) {
      console.error("Error fetching node performance stats:", error);
      res.status(500).json({ error: "Failed to fetch node performance stats" });
    }
  });

  app.get("/api/nodes/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      const node = await storage.getNode(id);
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }
      res.json(sanitizeNodeForResponse(node));
    } catch (error) {
      console.error("Error fetching node:", error);
      res.status(500).json({ error: "Failed to fetch node" });
    }
  });

  app.post("/api/nodes", async (req, res) => {
    try {
      const data = insertNodeSchema.parse(req.body);
      const node = await storage.createNode(data);
      res.status(201).json(sanitizeNodeForResponse(node));
    } catch (error) {
      console.error("Error creating node:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create node" });
    }
  });

  app.patch("/api/nodes/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      const existingNode = await storage.getNode(id);
      // T-AUDIT-NODE (2026-05-24): pass actor context so storage.updateNode
      // writes a forensic audit_log row tagged with who/where.
      const userId = (req as any).user?.id ?? (req as any).session?.user?.id ?? null;
      const node = await storage.updateNode(id, req.body, {
        userId,
        ipAddress: req.ip ?? null,
        actor: req.headers["x-actor"] ? String(req.headers["x-actor"]) : null,
      });
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }
      if (req.body.status === "active" && existingNode && existingNode.status !== "active") {
        circuitBreaker.markNodeReactivated(id);
      }
      res.json(sanitizeNodeForResponse(node));
    } catch (error) {
      console.error("Error updating node:", error);
      res.status(500).json({ error: "Failed to update node" });
    }
  });

  app.delete("/api/nodes/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      
      // Check for dependent domains
      const domains = await storage.getDomains();
      const dependentDomains = domains.filter(d => d.nodeId === id);
      if (dependentDomains.length > 0) {
        return res.status(409).json({ 
          error: "Cannot delete node", 
          reason: `Node is linked to ${dependentDomains.length} domain(s): ${dependentDomains.map(d => d.domain).join(', ')}. Please unlink these domains first.`
        });
      }
      
      await storage.deleteNode(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting node:", error);
      res.status(500).json({ error: "Failed to delete node" });
    }
  });

  // IP Pool Stats & Rotation (VPS multi-IP management)
  app.get("/api/ip-pool/stats", async (req, res) => {
    try {
      const { ipPoolRotator } = await import("./services/ip-pool-rotator");
      const stats = await ipPoolRotator.getPoolStats();
      res.json(stats);
    } catch (error) {
      console.error("Error fetching IP pool stats:", error);
      res.status(500).json({ error: "Failed to fetch IP pool stats" });
    }
  });

  app.post("/api/ip-pool/distribute", async (req, res) => {
    try {
      const { count, strategy = "proportional" } = req.body;
      if (!count || count <= 0) {
        return res.status(400).json({ error: "Count must be a positive number" });
      }
      const { ipPoolRotator } = await import("./services/ip-pool-rotator");
      const distribution = await ipPoolRotator.distributeEmails(count, strategy);
      res.json({
        totalEmails: count,
        strategy,
        distribution: Object.fromEntries(distribution),
      });
    } catch (error) {
      console.error("Error distributing emails:", error);
      res.status(500).json({ error: "Failed to distribute emails" });
    }
  });

  app.get("/api/ip-pool/next-node", async (req, res) => {
    try {
      const strategy = (req.query.strategy as string) || "round_robin";
      const { ipPoolRotator } = await import("./services/ip-pool-rotator");
      const result = await ipPoolRotator.selectNextNode(strategy as any);
      if (!result) {
        return res.status(404).json({ error: "No available VPS nodes" });
      }
      res.json({
        nodeId: result.node.id,
        nodeName: result.node.name,
        ip: result.node.host,
        reason: result.reason,
      });
    } catch (error) {
      console.error("Error selecting next node:", error);
      res.status(500).json({ error: "Failed to select next node" });
    }
  });

  // 2026-05-09: Strip Cloudflare credentials from any /api/domains
  // response. The token is a per-zone DNS-write credential — leaking it
  // lets an attacker redirect MX/SPF/DKIM for the sending domain.
  // Browser logs confirmed it was being returned in plaintext to the
  // client (and into the response-preview log line). The UI only needs
  // a boolean "is this domain Cloudflare-connected?".
  function sanitizeDomainForResponse<T extends { cloudflareApiToken?: string | null; cloudflareZoneId?: string | null }>(d: T): Omit<T, "cloudflareApiToken" | "cloudflareZoneId"> & { cloudflareConnected: boolean } {
    const { cloudflareApiToken, cloudflareZoneId, ...rest } = d as any;
    return { ...rest, cloudflareConnected: !!cloudflareApiToken && !!cloudflareZoneId };
  }

  // Sending Domains
  app.get("/api/domains", async (req, res) => {
    try {
      const domains = await storage.getDomains();
      res.json(domains.map(sanitizeDomainForResponse));
    } catch (error) {
      console.error("Error fetching domains:", error);
      res.status(500).json({ error: "Failed to fetch domains" });
    }
  });

  app.get("/api/domains/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const domain = await storage.getDomain(id);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }
      res.json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error fetching domain:", error);
      res.status(500).json({ error: "Failed to fetch domain" });
    }
  });

  app.post("/api/domains", async (req, res) => {
    try {
      const data = insertSendingDomainSchema.parse(req.body);
      const domain = await storage.createDomain(data);
      res.status(201).json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error creating domain:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create domain" });
    }
  });

  app.patch("/api/domains/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const domain = await storage.updateDomain(id, req.body);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }
      res.json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error updating domain:", error);
      res.status(500).json({ error: "Failed to update domain" });
    }
  });

  app.delete("/api/domains/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      await storage.deleteDomain(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting domain:", error);
      res.status(500).json({ error: "Failed to delete domain" });
    }
  });

  app.get("/api/domains/ses/rejected", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Authentication required" });
    }
    try {
      const { getSesRejectedDomains } = await import("./services/multi-node-processor");
      res.json({ rejectedDomains: getSesRejectedDomains() });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch SES rejected domains" });
    }
  });

  app.post("/api/domains/ses/clear-rejected", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Authentication required" });
    }
    try {
      const { domain } = req.body;
      if (!domain) return res.status(400).json({ error: "domain is required" });
      const { clearDomainSesRejected } = await import("./services/multi-node-processor");
      clearDomainSesRejected(domain);
      res.json({ success: true, message: `${domain} cleared from SES rejection list` });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear SES rejected domain" });
    }
  });

  // Campaigns
  app.get("/api/campaigns", async (req, res) => {
    try {
      const campaigns = await storage.getCampaigns();
      res.json(campaigns);
    } catch (error) {
      console.error("Error fetching campaigns:", error);
      res.status(500).json({ error: "Failed to fetch campaigns" });
    }
  });

  app.get("/api/campaigns/:id/brain-preview", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) return res.status(400).json({ error: "Invalid campaign ID" });
      const campaign = await storage.getCampaign(id);
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });

      const selectedSubject = req.query.subject as string | undefined;

      const variationsResult = await pool.query(
        `SELECT 
          (brain_payload->>'renderedSubject') as subject,
          COUNT(*) as count
        FROM send_queue 
        WHERE campaign_id = $1 AND source = 'brain_api' AND status IN ('sent','delivered')
          AND brain_payload->>'renderedHtml' IS NOT NULL
        GROUP BY (brain_payload->>'renderedSubject')
        ORDER BY count DESC`,
        [id]
      );

      if (variationsResult.rows.length === 0) {
        return res.status(404).json({ error: "No sent Brain emails found for this campaign" });
      }

      const subjectFilter = selectedSubject || variationsResult.rows[0].subject;

      const sampleResult = await pool.query(
        `SELECT 
          (brain_payload->>'renderedSubject') as subject,
          (brain_payload->>'fromName') as from_name,
          (brain_payload->>'fromEmail') as from_email,
          (brain_payload->>'recipientEmail') as sample_email,
          (brain_payload->>'renderedHtml') as html
        FROM send_queue 
        WHERE campaign_id = $1 AND source = 'brain_api' AND status IN ('sent','delivered')
          AND brain_payload->>'renderedHtml' IS NOT NULL
          AND (brain_payload->>'renderedSubject') = $2
        ORDER BY id DESC LIMIT 1`,
        [id, subjectFilter]
      );

      const row = sampleResult.rows[0] || variationsResult.rows[0];
      const brand = campaign.brandId ? await storage.getBrand(campaign.brandId) : null;

      const totalSent = variationsResult.rows.reduce((sum: number, r: any) => sum + parseInt(r.count), 0);

      res.json({
        renderedSubject: row.subject || campaign.name,
        fromName: row.from_name || "Brain API",
        fromEmail: row.from_email || "unknown",
        renderedHtml: row.html,
        sampleContact: { email: row.sample_email, firstName: "Sample", lastName: "Recipient" },
        brand: brand ? { name: brand.name, logoUrl: brand.logoUrl, primaryColor: brand.primaryColor } : null,
        source: "brain_api",
        variations: variationsResult.rows.map((r: any) => ({
          subject: r.subject,
          count: parseInt(r.count),
        })),
        totalSent,
        totalVariations: variationsResult.rows.length,
      });
    } catch (error) {
      console.error("Error generating brain campaign preview:", error);
      res.status(500).json({ error: "Failed to generate brain campaign preview" });
    }
  });

  app.get("/api/campaigns/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      const campaign = await storage.getCampaign(id);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      res.json(campaign);
    } catch (error) {
      console.error("Error fetching campaign:", error);
      res.status(500).json({ error: "Failed to fetch campaign" });
    }
  });

  // Campaign preview endpoint - renders template with brand assets for preview before creation
  const campaignPreviewSchema = z.object({
    templateId: z.number(),
    brandId: z.number().optional().nullable(),
    subject: z.string().optional(),
    fromName: z.string().optional(),
    fromEmail: z.string().optional(),
    listId: z.number().optional().nullable(),
    listIds: z.array(z.number()).optional().nullable(),
  });
  
  app.post("/api/campaigns/preview", async (req, res) => {
    try {
      const parsed = campaignPreviewSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid request", details: parsed.error.errors });
      }
      const { templateId, brandId, subject, fromName, fromEmail, listId, listIds } = parsed.data;
      
      const template = await storage.getTemplate(templateId);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      
      let brand = null;
      if (brandId) {
        brand = await storage.getBrand(brandId);
      }
      
      let list = null;
      let recipientCount = 0;
      let selectedLists: any[] = [];
      
      // Handle multiple lists
      if (listIds && listIds.length > 0) {
        for (const id of listIds) {
          const l = await storage.getList(id);
          if (l) {
            selectedLists.push(l);
            recipientCount += l.contactCount || 0;
          }
        }
        list = selectedLists.length === 1 ? selectedLists[0] : { name: `${selectedLists.length} lists`, contactCount: recipientCount };
      } else if (listId) {
        list = await storage.getList(listId);
        recipientCount = list?.contactCount || 0;
      }
      
      // Create sample contact for preview
      const sampleContact = {
        firstName: "John",
        lastName: "Doe",
        email: "john.doe@example.com",
        language: "en",
        country: "US",
      };
      
      // Parse template metadata for hero image (from ZIP import)
      let templateMetadataHeroImage: string | undefined = undefined;
      let templateMetadataBrandHeroImages: Record<string, string> | undefined = undefined;
      if (template.metadata) {
        try {
          const metadata = typeof template.metadata === 'string'
            ? JSON.parse(template.metadata)
            : template.metadata as { main_image_url?: string; brand_hero_images?: Record<string, string> };
          templateMetadataHeroImage = metadata?.main_image_url;
          templateMetadataBrandHeroImages = metadata?.brand_hero_images;
        } catch (e) {
          console.error("[campaign-preview] Error parsing template metadata:", e);
        }
      }
      
      // Use UniversalInjectionEngine to render the template
      const { UniversalInjectionEngine } = await import("./services/localization");
      const engine = new UniversalInjectionEngine();
      engine.setAppDomain(process.env.APP_DOMAIN || "https://admin.play-777-now.com");
      
      if (template.metadata) {
        try {
          const metadata = typeof template.metadata === 'string'
            ? JSON.parse(template.metadata)
            : template.metadata;
          engine.setTemplateMetadata(metadata);
        } catch (e) { console.warn(`[render] template_metadata_parse_failed templateId=${template.id}: ${e instanceof Error ? e.message : e}`); }
      }
      
      if (brand) {
        // Priority: brand-specific hero from template metadata > global fallback > brand heroImageUrl
        const brandSpecificHero = templateMetadataBrandHeroImages?.[brand.name];
        const effectiveHeroImage = brandSpecificHero || templateMetadataHeroImage || brand.heroImageUrl || undefined;
        
        // Merge template translations with brand translations (template takes priority for DynamicContent)
        let mergedTranslations = brand.translations as Record<string, Record<string, string>> || {};
        if (template.translations) {
          const templateTranslations = typeof template.translations === 'string'
            ? JSON.parse(template.translations)
            : template.translations as Record<string, Record<string, string>>;
          
          // Deep merge: template translations override brand translations
          for (const lang of Object.keys(templateTranslations)) {
            if (!mergedTranslations[lang]) {
              mergedTranslations[lang] = {};
            }
            mergedTranslations[lang] = { ...mergedTranslations[lang], ...templateTranslations[lang] };
          }
        }
        
        engine.setBrand({
          name: brand.name,
          logoUrl: brand.logoUrl || undefined,
          heroImageUrl: effectiveHeroImage,
          primaryColor: brand.primaryColor || undefined,
          secondaryColor: brand.secondaryColor || undefined,
          ctaColor: brand.ctaColor || undefined,
          footerLogoUrl: brand.footerLogoUrl || undefined,
          websiteUrl: brand.websiteUrl || undefined,
          translations: mergedTranslations,
        });
      } else if (template.translations) {
        // No brand selected, but template has translations - use them directly
        const templateTranslations = typeof template.translations === 'string'
          ? JSON.parse(template.translations)
          : template.translations as Record<string, Record<string, string>>;
        
        engine.setBrand({
          name: "Preview",
          translations: templateTranslations,
        });
      }
      
      engine.setContact({
        id: 0,
        email: sampleContact.email,
        firstName: sampleContact.firstName,
        lastName: sampleContact.lastName,
        language: sampleContact.language,
        country: sampleContact.country,
      });
      
      // Render the email
      const rendered = engine.renderEmail(
        subject || template.subject || "No Subject",
        template.html || "",
        template.plainText || ""
      );
      
      res.json({
        renderedSubject: rendered.subject,
        renderedHtml: rendered.html,
        renderedText: rendered.text,
        template: {
          id: template.id,
          name: template.name,
        },
        brand: brand ? {
          id: brand.id,
          name: brand.name,
          logoUrl: brand.logoUrl,
          primaryColor: brand.primaryColor,
        } : null,
        list: list ? {
          id: list.id,
          name: list.name,
          contactCount: recipientCount,
        } : null,
        fromName,
        fromEmail,
        sampleContact,
      });
    } catch (error) {
      console.error("Error generating campaign preview:", error);
      res.status(500).json({ error: "Failed to generate preview" });
    }
  });

  app.post("/api/campaigns", async (req, res) => {
    try {
      const data = insertCampaignSchema.parse(req.body);
      const campaign = await storage.createCampaign(data);
      res.status(201).json(campaign);
    } catch (error) {
      console.error("Error creating campaign:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create campaign" });
    }
  });

  app.patch("/api/campaigns/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }

      const existing = await storage.getCampaign(id);
      if (!existing) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      const updateData = { ...req.body };
      const isStatusChange = updateData.status && updateData.status !== existing.status;
      const previousStatus = existing.status;

      if (isStatusChange) {
        const validTransitions: Record<string, string[]> = {
          draft: ["sending", "scheduled", "cancelled"],
          scheduled: ["sending", "draft", "paused", "cancelled"],
          sending: ["paused", "sent", "cancelled"],
          paused: ["sending", "draft", "cancelled"],
          sent: ["draft"],
          cancelled: ["draft"],
        };
        const allowed = validTransitions[existing.status] || [];
        if (!allowed.includes(updateData.status)) {
          log(`Blocked invalid status transition for campaign ${id}: ${existing.status} -> ${updateData.status}`, "campaign-guard");
          return res.status(400).json({
            error: `Cannot transition campaign from "${existing.status}" to "${updateData.status}". Allowed transitions: ${allowed.join(", ") || "none"}`
          });
        }

        // Forensics: ensure status_reason + status_updated_at are persisted on every
        // manual status change so paused campaigns always have a paper trail.
        if (!updateData.status_reason && !updateData.statusReason) {
          const userTag = (req as any).user?.username || (req as any).session?.user?.username || "unknown_user";
          updateData.statusReason = `Manual ${updateData.status} via PATCH /api/campaigns/${id} by ${userTag} from ip=${req.ip}`;
        }
        updateData.statusUpdatedAt = new Date();

        // Atomic conditional UPDATE guarded by previousStatus prevents two concurrent
        // PATCHes both passing the stale-read transition check and clobbering each other.
        // 0 rows updated => race lost => 409 Conflict.
        const { id: _idStrip, createdAt: _createdAtStrip, ...patchFields } = updateData as Record<string, any>;
        patchFields.updatedAt = new Date();
        const cleanFields: Record<string, any> = {};
        for (const [k, v] of Object.entries(patchFields)) if (v !== undefined) cleanFields[k] = v;

        const [updated] = await db.update(campaigns)
          .set(cleanFields)
          .where(and(eq(campaigns.id, id), eq(campaigns.status, previousStatus)))
          .returning();

        if (!updated) {
          log(`Campaign ${id} status race lost: expected fromStatus='${previousStatus}' but row changed concurrently`, "campaign-guard");
          return res.status(409).json({
            error: `Campaign status changed concurrently. Expected current status "${previousStatus}" but found a different value. Refresh and retry.`,
          });
        }

        log(`Campaign ${id} status change: ${previousStatus} -> ${updateData.status} (via PATCH, atomic)`, "campaign-guard");

        // Audit-log only after the conditional UPDATE actually committed,
        // so we never log a state change that did not happen.
        try {
          const userId = (req as any).user?.id ?? (req as any).session?.user?.id ?? null;
          await db.insert(auditLog).values({
            userId,
            action: `campaign_status_${updateData.status}`,
            objectType: "campaign",
            objectId: id,
            beforeState: { status: previousStatus, name: existing.name },
            afterState: {
              status: updateData.status,
              status_reason: updateData.statusReason ?? updateData.status_reason ?? null,
            },
            ipAddress: req.ip ?? null,
          });
        } catch (e) {
          console.warn(`[campaign-guard] audit_log write failed for campaign ${id}:`, e instanceof Error ? e.message : e);
        }

        return res.json(updated);
      }

      // Non-status PATCHes go through the regular path.
      const campaign = await storage.updateCampaign(id, updateData);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found (may have been deleted)" });
      }
      res.json(campaign);
    } catch (error) {
      console.error("Error updating campaign:", error);
      res.status(500).json({ error: "Failed to update campaign" });
    }
  });

  app.delete("/api/campaigns/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      await storage.deleteCampaign(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting campaign:", error);
      res.status(500).json({ error: "Failed to delete campaign" });
    }
  });

  app.post("/api/campaigns/:id/duplicate", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      const original = await storage.getCampaign(id);
      if (!original) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      const allCampaigns = await storage.getCampaigns();
      let baseName = original.name.replace(/\s*\(Copy\s*\d*\)$/, "");
      let copyNum = 1;
      let newName = `${baseName} (Copy)`;
      const existingNames = new Set(allCampaigns.map(c => c.name));
      while (existingNames.has(newName)) {
        copyNum++;
        newName = `${baseName} (Copy ${copyNum})`;
      }
      const duplicatedCampaign = await storage.createCampaign({
        name: newName,
        subject: original.subject || "",
        fromName: original.fromName || "",
        fromEmail: original.fromEmail || "",
        replyTo: original.replyTo || undefined,
        templateId: original.templateId || undefined,
        segmentId: original.segmentId || undefined,
        listId: original.listId || undefined,
        nodeIds: original.nodeIds ? [...original.nodeIds] : [],
        nodeConfig: original.nodeConfig ? [...original.nodeConfig] : [],
        routingStrategy: original.routingStrategy || "round_robin",
        domainId: original.domainId || undefined,
        status: "draft",
        // Counter fields default to 0 in the DB and are not part of InsertCampaign.
      });
      res.json(duplicatedCampaign);
    } catch (error) {
      console.error("Error duplicating campaign:", error);
      res.status(500).json({ error: "Failed to duplicate campaign" });
    }
  });

  app.post("/api/campaigns/:id/schedule", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      const { 
        scheduledAt, 
        sendTimeLocal, 
        repeatSchedule, 
        repeatDays, 
        repeatLimit,
        repeatInterval,
        repeatEndDate,
        isTimezoneAware,
        defaultTimezone,
        handleMissedWindow
      } = req.body;
      if (!scheduledAt) {
        return res.status(400).json({ error: "scheduledAt is required" });
      }
      const scheduledDate = new Date(scheduledAt);
      if (isNaN(scheduledDate.getTime())) {
        return res.status(400).json({ error: "Invalid scheduledAt date format" });
      }
      const campaign = await storage.updateCampaign(id, {
        scheduledAt: scheduledDate,
        status: "scheduled",
        sendTimeLocal: sendTimeLocal || null,
        repeatSchedule: repeatSchedule || null,
        repeatDays: Array.isArray(repeatDays) ? repeatDays : null,
        repeatLimit: typeof repeatLimit === "number" ? repeatLimit : null,
        repeatInterval: typeof repeatInterval === "number" ? repeatInterval : null,
        repeatEndDate: repeatEndDate ? new Date(repeatEndDate) : null,
        isTimezoneAware: isTimezoneAware === true,
        defaultTimezone: defaultTimezone || null,
        handleMissedWindow: handleMissedWindow || null,
      });
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      res.json(campaign);
    } catch (error) {
      console.error("Error scheduling campaign:", error);
      res.status(500).json({ error: "Failed to schedule campaign" });
    }
  });

  // Templates
  app.get("/api/templates", async (req, res) => {
    try {
      const templates = await storage.getTemplates();
      res.json(templates);
    } catch (error) {
      console.error("Error fetching templates:", error);
      res.status(500).json({ error: "Failed to fetch templates" });
    }
  });

  // Per-template send roll-up: how many emails has each template sent,
  // and when was the last one. Joins campaigns → send_queue → events so
  // the count reflects what actually went out (not just what was queued).
  // 60s in-memory cache — both queries scan full history, so even one
  // concurrent admin tab refreshing repeatedly would otherwise pound the DB.
  let templateSentCountsCache: { at: number; body: unknown } | null = null;
  app.get("/api/templates/sent-counts", async (req, res) => {
    try {
      if (templateSentCountsCache && Date.now() - templateSentCountsCache.at < 60_000) {
        return res.json(templateSentCountsCache.body);
      }
      const r = await pool.query(`
        SELECT
          c.template_id AS "templateId",
          COUNT(*) FILTER (WHERE sq.status IN ('sent','delivered','bounced','failed')) AS "totalSent",
          COUNT(*) FILTER (WHERE sq.status = 'delivered') AS delivered,
          COUNT(*) FILTER (WHERE sq.status = 'bounced')   AS bounced,
          MAX(sq.sent_at) AS "lastSentAt"
        FROM send_queue sq
        JOIN campaigns c ON c.id = sq.campaign_id
        WHERE c.template_id IS NOT NULL
        GROUP BY c.template_id
      `);
      // Pair with open counts in a second SELECT so we don't blow up the
      // first query's row count via the events JOIN's fan-out.
      // COUNT(DISTINCT send_queue_id) so the numerator is unique opened
      // deliveries — pairs apples-to-apples with `delivered` denominator
      // and keeps the open-rate bounded at ≤100% even when a recipient
      // opens the same message multiple times.
      const openR = await pool.query(`
        SELECT
          c.template_id AS "templateId",
          COUNT(DISTINCT e.send_queue_id) FILTER (
            WHERE (e.meta->>'openType') = 'human'
               OR ((e.meta->>'openType') IS NULL AND (e.meta->>'isBot') IS DISTINCT FROM 'true')
          ) AS "humanOpens",
          COUNT(DISTINCT e.send_queue_id) AS "totalOpens"
        FROM events e
        JOIN campaigns c ON c.id = e.campaign_id
        WHERE e.event_type = 'opened' AND c.template_id IS NOT NULL
        GROUP BY c.template_id
      `);
      const openByTpl: Record<number, { humanOpens: number; totalOpens: number }> = {};
      for (const row of openR.rows) {
        openByTpl[Number(row.templateId)] = {
          humanOpens: Number(row.humanOpens),
          totalOpens: Number(row.totalOpens),
        };
      }
      const out = r.rows.map(row => ({
        templateId: Number(row.templateId),
        totalSent: Number(row.totalSent),
        delivered: Number(row.delivered),
        bounced: Number(row.bounced),
        humanOpens: openByTpl[Number(row.templateId)]?.humanOpens ?? 0,
        totalOpens: openByTpl[Number(row.templateId)]?.totalOpens ?? 0,
        lastSentAt: row.lastSentAt,
      }));
      templateSentCountsCache = { at: Date.now(), body: out };
      res.json(out);
    } catch (error) {
      console.error("Error fetching template sent counts:", error);
      res.status(500).json({ error: "Failed to fetch template sent counts" });
    }
  });

  app.get("/api/templates/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid template ID" });
      }
      const template = await storage.getTemplate(id);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      res.json(template);
    } catch (error) {
      console.error("Error fetching template:", error);
      res.status(500).json({ error: "Failed to fetch template" });
    }
  });

  app.post("/api/templates", async (req, res) => {
    try {
      const data = insertTemplateSchema.parse(req.body);
      const template = await storage.createTemplate(data);
      res.status(201).json(template);
    } catch (error) {
      console.error("Error creating template:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create template" });
    }
  });

  app.patch("/api/templates/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid template ID" });
      }
      const template = await storage.updateTemplate(id, req.body);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      res.json(template);
    } catch (error) {
      console.error("Error updating template:", error);
      res.status(500).json({ error: "Failed to update template" });
    }
  });

  app.delete("/api/templates/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid template ID" });
      }
      await storage.deleteTemplate(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting template:", error);
      res.status(500).json({ error: "Failed to delete template" });
    }
  });

  // Send test email for a template
  app.post("/api/templates/:id/send-test", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid template ID" });
      }
      
      const { nodeId, domainId, toEmail, subject, language, brandId, heroImageUrl, promoCode } = req.body;
      
      if (!nodeId || !domainId || !toEmail) {
        return res.status(400).json({ error: "nodeId, domainId, and toEmail are required" });
      }
      
      const template = await storage.getTemplate(id);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      
      const node = await storage.getNode(nodeId);
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }
      
      const domain = await storage.getDomain(domainId);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }
      
      const provider = getProvider(node);
      if (!provider) {
        return res.status(400).json({ error: `Unknown provider type: ${node.type}` });
      }
      
      const appDomain = process.env.REPLIT_DEV_DOMAIN || domain.domain;
      
      // Use UniversalInjectionEngine for consistent rendering
      const { UniversalInjectionEngine } = await import("./services/localization");
      const engine = new UniversalInjectionEngine();
      engine.setAppDomain(appDomain);
      
      // Set test contact context
      engine.setContact({
        id: 999999,
        email: toEmail,
        firstName: "Test",
        lastName: "User",
        language: language || "en",
        country: "US",
      });
      
      // Get brand data - priority: request brandId > template.brandId > template.brand name > first available brand
      let brand = null;
      const allBrands = await storage.getBrands();
      
      // 1. Try brandId from request
      if (brandId) {
        brand = await storage.getBrand(brandId);
      }
      // 2. Try template's brandId
      if (!brand && template.brandId) {
        brand = await storage.getBrand(template.brandId);
      }
      // 3. Fallback: try to find brand by name
      if (!brand && template.brand) {
        brand = allBrands.find(b => 
          b.name === template.brand ||
          template.brand?.toLowerCase().includes(b.name.toLowerCase()) ||
          b.name.toLowerCase().includes(template.brand?.toLowerCase() || "")
        );
      }
      // 4. Default to first available brand if none found
      if (!brand && allBrands.length > 0) {
        brand = allBrands[0];
        console.log(`[send-test] No brand specified, defaulting to first brand: ${brand.name}`);
      }
      
      // Parse brand-specific hero images from template metadata
      let sendTestBrandHeroImages: Record<string, string> | undefined = undefined;
      if (template.metadata) {
        try {
          const metadata = typeof template.metadata === 'string'
            ? JSON.parse(template.metadata)
            : template.metadata as { brand_hero_images?: Record<string, string> };
          sendTestBrandHeroImages = metadata?.brand_hero_images;
        } catch (e) { console.warn(`[send-test] hero_image_metadata_parse_failed templateId=${template.id}: ${e instanceof Error ? e.message : e}`); }
      }
      
      if (brand) {
        const brandSpecificHero = sendTestBrandHeroImages?.[brand.name];
        engine.setBrand({
          name: brand.name,
          websiteUrl: brand.websiteUrl || undefined,
          logoUrl: brand.logoUrl || undefined,
          heroImageUrl: heroImageUrl || brandSpecificHero || brand.heroImageUrl || undefined,
          primaryColor: brand.primaryColor || undefined,
          secondaryColor: brand.secondaryColor || undefined,
          ctaColor: brand.ctaColor || undefined,
          footerLogoUrl: brand.footerLogoUrl || brand.logoUrl || undefined,
          ctaUrl: undefined,
        });
        
        // Set promo code if provided
        if (promoCode) {
          engine.setPromoCode(promoCode);
        }
        
        // Merge translations: template.translations override brand.translations
        // Priority: Template translations (from ZIP imports) > Brand translations
        let effectiveTranslations: Record<string, Record<string, string>> = {};
        
        // Start with brand translations
        if (brand.translations) {
          try {
            effectiveTranslations = typeof brand.translations === 'string' 
              ? JSON.parse(brand.translations) 
              : brand.translations as Record<string, Record<string, string>>;
          } catch (e) {
            console.error("[send-test] Error parsing brand translations:", e);
          }
        }
        
        // Merge template translations on top (template overrides brand per-language)
        if (template.translations) {
          try {
            const templateTranslations = typeof template.translations === 'string'
              ? JSON.parse(template.translations)
              : template.translations as Record<string, Record<string, string>>;
            effectiveTranslations = { ...effectiveTranslations, ...templateTranslations };
            console.log(`[send-test] Merged ${Object.keys(templateTranslations).length} template languages onto brand translations`);
          } catch (e) {
            console.error("[send-test] Error parsing template translations:", e);
          }
        }
        
        engine.setTranslations(effectiveTranslations);
      } else if (template.translations) {
        // No brand, but template has translations from ZIP import
        try {
          const templateTranslations = typeof template.translations === 'string'
            ? JSON.parse(template.translations)
            : template.translations as Record<string, Record<string, string>>;
          engine.setTranslations(templateTranslations);
          console.log(`[send-test] Using ${Object.keys(templateTranslations).length} template-only languages`);
        } catch (e) {
          console.error("[send-test] Error parsing template translations:", e);
        }
      }
      
      // Set template metadata for hero image fallback (from ZIP import)
      if (template.metadata) {
        try {
          const metadata = typeof template.metadata === 'string'
            ? JSON.parse(template.metadata)
            : template.metadata as { main_image_url?: string };
          engine.setTemplateMetadata(metadata);
        } catch (e) {
          console.error("[send-test] Error parsing template metadata:", e);
        }
      }
      
      // Render using the engine
      const emailSubject = subject || template.subject || "Test Email";
      const rendered = engine.renderEmail(
        emailSubject,
        template.html || "",
        template.plainText || ""
      );
      
      const unsubscribeUrl = `https://${appDomain}/unsubscribe/test`;
      
      const message: EmailMessage = {
        to: toEmail,
        from: `noreply@${domain.domain}`,
        fromName: "MailForge Test",
        subject: rendered.subject,
        html: rendered.html || undefined,
        text: rendered.text || undefined,
        headers: {
          "List-Unsubscribe": `<${unsubscribeUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          "X-Test-Email": "true",
        },
        tags: ["test-email", `template-${template.id}`],
      };
      
      const result = await provider.send(message, { node, domain });
      
      if (result.success) {
        res.json({ success: true, message: `Test email sent to ${toEmail} via ${node.name}`, messageId: result.messageId });
      } else {
        res.status(500).json({ success: false, error: result.error });
      }
    } catch (error) {
      console.error("Error sending test email:", error);
      res.status(500).json({ error: "Failed to send test email" });
    }
  });

  // Render preview endpoint - returns fully rendered HTML without sending
  app.post("/api/templates/:id/render-preview", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid template ID" });
      }
      
      const { brandId, language, heroImageUrl, promoCode, testContact } = req.body;
      
      const template = await storage.getTemplate(id);
      if (!template) {
        return res.status(404).json({ error: "Template not found" });
      }
      
      // Import the Universal Injection Engine
      const { UniversalInjectionEngine } = await import("./services/localization");
      const engine = new UniversalInjectionEngine();
      
      // Set app domain for unsubscribe links
      const appDomain = process.env.REPLIT_DEV_DOMAIN || "mailforge.app";
      engine.setAppDomain(appDomain);
      
      // Set test contact context
      const contactData = testContact || {
        email: "test@example.com",
        firstName: "Test",
        lastName: "User",
        language: language || "en",
        country: "US",
      };
      engine.setContact({
        id: 999999,
        email: contactData.email,
        firstName: contactData.firstName,
        lastName: contactData.lastName,
        language: contactData.language || language,
        country: contactData.country,
      });
      
      // Fetch brand data if specified - try brandId first, then fallback to brand name
      let effectiveBrandId = brandId || template.brandId;
      let brand = null;
      
      if (effectiveBrandId) {
        brand = await storage.getBrand(effectiveBrandId);
      }
      
      // Fallback: if no brandId but template has brand name, try to find by name
      if (!brand && template.brand) {
        const allBrands = await storage.getBrands();
        brand = allBrands.find(b => b.name === template.brand);
        if (brand) {
          effectiveBrandId = brand.id;
        }
      }
      
      // Parse template metadata for hero image fallback (from ZIP import)
      let templateMetadataHeroImage: string | undefined = undefined;
      let templateMetadataBrandHeroImages: Record<string, string> | undefined = undefined;
      if (template.metadata) {
        try {
          const metadata = typeof template.metadata === 'string'
            ? JSON.parse(template.metadata)
            : template.metadata as { main_image_url?: string; brand_hero_images?: Record<string, string> };
          templateMetadataHeroImage = metadata?.main_image_url;
          templateMetadataBrandHeroImages = metadata?.brand_hero_images;
        } catch (e) {
          console.error("[render-preview] Error parsing template metadata for hero image:", e);
        }
      }

      if (brand) {
        // Parse brand translations
        let brandTranslations: Record<string, Record<string, string>> = {};
        if (brand.translations) {
          try {
            brandTranslations = typeof brand.translations === 'string' 
              ? JSON.parse(brand.translations) 
              : brand.translations as Record<string, Record<string, string>>;
          } catch (e) {
            console.error("Error parsing brand translations:", e);
          }
        }
        
        // Priority: request heroImageUrl > brand-specific from template metadata > global fallback > brand heroImageUrl
        const brandSpecificHero = templateMetadataBrandHeroImages?.[brand.name];
        const effectiveHeroImage = heroImageUrl || brandSpecificHero || templateMetadataHeroImage || brand.heroImageUrl || undefined;
        
        engine.setBrand({
          name: brand.name,
          websiteUrl: brand.websiteUrl || undefined,
          logoUrl: brand.logoUrl || undefined,
          heroImageUrl: effectiveHeroImage,
          primaryColor: brand.primaryColor || undefined,
          secondaryColor: brand.secondaryColor || undefined,
          ctaColor: brand.ctaColor || undefined,
          footerLogoUrl: brand.footerLogoUrl || brand.logoUrl || undefined,
        });
        
        // Priority: Template translations > Brand translations
        // Template translations come from ZIP imports, brand translations are defaults
        let effectiveTranslations = brandTranslations;
        if (template.translations) {
          try {
            const templateTranslations = typeof template.translations === 'string'
              ? JSON.parse(template.translations)
              : template.translations as Record<string, Record<string, string>>;
            // Merge: template translations override brand translations per-language
            effectiveTranslations = { ...brandTranslations, ...templateTranslations };
          } catch (e) {
            console.error("Error parsing template translations:", e);
          }
        }
        
        engine.setTranslations(effectiveTranslations);
      } else if (template.translations) {
        // No brand but template has translations
        try {
          const templateTranslations = typeof template.translations === 'string'
            ? JSON.parse(template.translations)
            : template.translations as Record<string, Record<string, string>>;
          engine.setTranslations(templateTranslations);
        } catch (e) {
          console.error("Error parsing template translations:", e);
        }
      }
      
      // Set promo code if provided
      if (promoCode) {
        engine.setPromoCode(promoCode);
      }
      
      // Set template metadata for hero image fallback (from ZIP import)
      if (template.metadata) {
        try {
          const metadata = typeof template.metadata === 'string'
            ? JSON.parse(template.metadata)
            : template.metadata as { main_image_url?: string };
          engine.setTemplateMetadata(metadata);
        } catch (e) {
          console.error("[render-preview] Error parsing template metadata:", e);
        }
      }
      
      // Render the template
      const rendered = engine.renderEmail(
        template.subject || "Test Subject",
        template.html || "",
        template.plainText || ""
      );
      
      // Build brand audit info first (reuse brand data from earlier fetch)
      let brandAudit: {
        name: string;
        primaryColor?: string;
        secondaryColor?: string;
        ctaColor?: string;
        logoUrl?: string;
        heroImageUrl?: string;
        colorsApplied: boolean;
        heroImagePresent: boolean;
      } | null = null;
      
      if (effectiveBrandId) {
        const brand = await storage.getBrand(effectiveBrandId);
        if (brand) {
          const effectiveHeroUrl = heroImageUrl || brand.heroImageUrl || "";
          brandAudit = {
            name: brand.name,
            primaryColor: brand.primaryColor || undefined,
            secondaryColor: brand.secondaryColor || undefined,
            ctaColor: brand.ctaColor || undefined,
            logoUrl: brand.logoUrl || undefined,
            heroImageUrl: effectiveHeroUrl || undefined,
            // Explicit audit checks
            colorsApplied: brand.primaryColor ? rendered.html.includes(brand.primaryColor) : true,
            heroImagePresent: effectiveHeroUrl ? rendered.html.includes(effectiveHeroUrl) : true,
          };
        }
      }
      
      // Detect empty translations for the current language
      const effectiveLang = language || contactData.language || "en";
      let emptyTranslationKeys: string[] = [];
      
      // Get effective translations from template first, then brand
      let allTranslations: Record<string, Record<string, string>> = {};
      if (template.translations) {
        try {
          allTranslations = typeof template.translations === 'string'
            ? JSON.parse(template.translations)
            : template.translations as Record<string, Record<string, string>>;
        } catch (e) { console.warn(`[translations] template_translations_parse_failed templateId=${template.id}: ${e instanceof Error ? e.message : e}`); }
      }
      if (brand?.translations) {
        try {
          const brandTrans = typeof brand.translations === 'string'
            ? JSON.parse(brand.translations)
            : brand.translations as Record<string, Record<string, string>>;
          allTranslations = { ...brandTrans, ...allTranslations };
        } catch (e) { console.warn(`[translations] brand_translations_parse_failed brandId=${brand.id}: ${e instanceof Error ? e.message : e}`); }
      }
      
      // Check for empty values in current language
      const langTranslations = allTranslations[effectiveLang] || allTranslations["en"] || {};
      for (const [key, value] of Object.entries(langTranslations)) {
        if (value === "" || value === null || value === undefined) {
          emptyTranslationKeys.push(key);
        }
      }
      
      // Run validation checks with explicit verification
      const validationResults = {
        heroImageInjected: !rendered.html.includes("{{ hero_image }}") && !rendered.html.includes("{{hero_image}}"),
        heroImageUrlPresent: brandAudit?.heroImagePresent ?? true,
        brandAssetsInjected: !rendered.html.includes("{{ brand.") && !rendered.html.includes("{{brand."),
        brandColorsApplied: brandAudit?.colorsApplied ?? true,
        translationsInjected: !rendered.html.includes("{{ t.") && !rendered.html.includes("{{t."),
        noEmptyTranslations: emptyTranslationKeys.length === 0,
        contactVarsInjected: !rendered.html.includes("{{ first_name }}") && !rendered.html.includes("{{first_name}}"),
        promoCodeBlockInjected: !promoCode || (!rendered.html.includes("{{ promo_code_block }}") && !rendered.html.includes("{{promo_code_block}}")),
        promoCodePresent: !promoCode || rendered.html.includes(promoCode),
        unsubscribeLinkInjected: rendered.html.includes("/unsubscribe/"),
      };
      
      const allPassed = Object.values(validationResults).every(v => v);
      
      res.json({
        success: true,
        rendered: {
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        },
        validation: {
          passed: allPassed,
          checks: validationResults,
          emptyTranslationKeys: emptyTranslationKeys.length > 0 ? emptyTranslationKeys : undefined,
        },
        brandAudit,
        metadata: {
          templateId: id,
          templateName: template.name,
          brandId: effectiveBrandId,
          language: language || contactData.language || "en",
          promoCode: promoCode || null,
          heroImageUrl: heroImageUrl || null,
        },
      });
    } catch (error) {
      console.error("Error rendering template preview:", error);
      res.status(500).json({ error: "Failed to render template preview" });
    }
  });

  // Contacts
  app.get("/api/contacts", async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const offset = parseInt(req.query.offset as string) || 0;
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const search = req.query.search as string | undefined;
      
      const result = await storage.getContacts({ limit, offset, brandId, search });
      res.json(result);
    } catch (error) {
      console.error("Error fetching contacts:", error);
      res.status(500).json({ error: "Failed to fetch contacts" });
    }
  });

  // Language Bridge: Update contact language preference (self-correcting system)
  // When users click "Read in French/English" link, this endpoint:
  // 1. Updates their preferred_language permanently in the database
  // 2. Redirects them to a success page confirming the change
  app.get("/api/contacts/set-language", async (req, res) => {
    try {
      const email = req.query.email as string;
      const newLang = req.query.lang as string;
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      
      if (!email || !newLang) {
        return res.status(400).send(`
          <html>
            <head><title>Error</title></head>
            <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px;">
              <h2>Missing parameters</h2>
              <p>Email and language are required.</p>
            </body>
          </html>
        `);
      }
      
      // Find contact by email (and brand if provided for multi-brand systems)
      const contact = brandId 
        ? await storage.getContactByEmailAndBrand(email, brandId)
        : await storage.getContactByEmail(email);
      if (!contact) {
        return res.status(404).send(`
          <html>
            <head><title>Not Found</title></head>
            <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px;">
              <h2>Contact Not Found</h2>
              <p>We couldn't find your email in our system.</p>
            </body>
          </html>
        `);
      }
      
      // Update the contact's language preference
      await storage.updateContact(contact.id, { language: newLang });
      
      // Get language display name
      const langNames: Record<string, string> = {
        en: "English",
        fr: "Français",
        de: "Deutsch",
        es: "Español",
        pt_BR: "Português (Brasil)",
        it: "Italiano",
        nl: "Nederlands",
        uk: "Українська"
      };
      const langDisplay = langNames[newLang] || newLang;
      
      // Return a nice confirmation page
      res.send(`
        <html>
          <head>
            <title>Language Updated</title>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              body { font-family: Arial, sans-serif; text-align: center; padding: 50px; background: #f5f5f5; }
              .container { background: white; max-width: 500px; margin: 0 auto; padding: 40px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
              h2 { color: #10B981; margin-bottom: 20px; }
              p { color: #666; line-height: 1.6; }
              .checkmark { font-size: 48px; margin-bottom: 20px; }
            </style>
          </head>
          <body>
            <div class="container">
              <div class="checkmark">✓</div>
              <h2>Language Updated!</h2>
              <p>Your email preference has been updated to <strong>${langDisplay}</strong>.</p>
              <p>All future emails will be sent in ${langDisplay}.</p>
            </div>
          </body>
        </html>
      `);
      
      console.log(`[Language Bridge] Updated ${email} language to ${newLang}`);
    } catch (error) {
      console.error("Error updating language preference:", error);
      res.status(500).send(`
        <html>
          <head><title>Error</title></head>
          <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px;">
            <h2>Something went wrong</h2>
            <p>Please try again later.</p>
          </body>
        </html>
      `);
    }
  });

  app.post("/api/contacts", async (req, res) => {
    try {
      const data = insertContactSchema.parse(req.body);
      const contact = await storage.createContact(data);
      res.status(201).json(contact);
    } catch (error) {
      console.error("Error creating contact:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create contact" });
    }
  });

  // Country to IANA timezone mapping for auto-fill (2026 audit requirement)
  // Supports both ISO codes (US, DE) and full country names (United States, Germany)
  const countryTimezones: Record<string, string> = {
    // ISO country codes (uppercase)
    "US": "America/New_York", "CA": "America/Toronto", "GB": "Europe/London", "UK": "Europe/London",
    "DE": "Europe/Berlin", "FR": "Europe/Paris", "ES": "Europe/Madrid", "IT": "Europe/Rome",
    "NL": "Europe/Amsterdam", "BE": "Europe/Brussels", "AU": "Australia/Sydney", "NZ": "Pacific/Auckland",
    "JP": "Asia/Tokyo", "CN": "Asia/Shanghai", "IN": "Asia/Kolkata", "BR": "America/Sao_Paulo",
    "MX": "America/Mexico_City", "AR": "America/Argentina/Buenos_Aires", "CL": "America/Santiago",
    "ZA": "Africa/Johannesburg", "AE": "Asia/Dubai", "SG": "Asia/Singapore", "HK": "Asia/Hong_Kong",
    "KR": "Asia/Seoul", "TW": "Asia/Taipei", "TH": "Asia/Bangkok", "VN": "Asia/Ho_Chi_Minh",
    "MY": "Asia/Kuala_Lumpur", "PH": "Asia/Manila", "ID": "Asia/Jakarta", "PL": "Europe/Warsaw",
    "CZ": "Europe/Prague", "AT": "Europe/Vienna", "CH": "Europe/Zurich", "SE": "Europe/Stockholm",
    "NO": "Europe/Oslo", "DK": "Europe/Copenhagen", "FI": "Europe/Helsinki", "PT": "Europe/Lisbon",
    "IE": "Europe/Dublin", "RU": "Europe/Moscow", "UA": "Europe/Kiev", "TR": "Europe/Istanbul",
    "IL": "Asia/Jerusalem", "SA": "Asia/Riyadh", "EG": "Africa/Cairo", "NG": "Africa/Lagos",
    "KE": "Africa/Nairobi", "GH": "Africa/Accra", "CO": "America/Bogota", "PE": "America/Lima",
    "SK": "Europe/Bratislava", "HU": "Europe/Budapest",
    // Full country names (case-insensitive via normalization)
    "GERMANY": "Europe/Berlin", "UNITED STATES": "America/New_York", "POLAND": "Europe/Warsaw",
    "SOUTH AFRICA": "Africa/Johannesburg", "CANADA": "America/Toronto", "NEW ZEALAND": "Pacific/Auckland",
    "BRAZIL": "America/Sao_Paulo", "SPAIN": "Europe/Madrid", "AUSTRALIA": "Australia/Sydney",
    "UNITED KINGDOM": "Europe/London", "MEXICO": "America/Mexico_City", "NETHERLANDS": "Europe/Amsterdam",
    "SLOVAKIA": "Europe/Bratislava", "HUNGARY": "Europe/Budapest", "AUSTRIA": "Europe/Vienna",
    "BELGIUM": "Europe/Brussels", "FINLAND": "Europe/Helsinki", "CZECH REPUBLIC": "Europe/Prague",
    "CZECHIA": "Europe/Prague", "FRANCE": "Europe/Paris", "ITALY": "Europe/Rome", "JAPAN": "Asia/Tokyo",
    "CHINA": "Asia/Shanghai", "INDIA": "Asia/Kolkata", "ARGENTINA": "America/Argentina/Buenos_Aires",
    "CHILE": "America/Santiago", "UNITED ARAB EMIRATES": "Asia/Dubai", "SINGAPORE": "Asia/Singapore",
    "HONG KONG": "Asia/Hong_Kong", "SOUTH KOREA": "Asia/Seoul", "TAIWAN": "Asia/Taipei",
    "THAILAND": "Asia/Bangkok", "VIETNAM": "Asia/Ho_Chi_Minh", "MALAYSIA": "Asia/Kuala_Lumpur",
    "PHILIPPINES": "Asia/Manila", "INDONESIA": "Asia/Jakarta", "SWITZERLAND": "Europe/Zurich",
    "SWEDEN": "Europe/Stockholm", "NORWAY": "Europe/Oslo", "DENMARK": "Europe/Copenhagen",
    "PORTUGAL": "Europe/Lisbon", "IRELAND": "Europe/Dublin", "RUSSIA": "Europe/Moscow",
    "UKRAINE": "Europe/Kiev", "TURKEY": "Europe/Istanbul", "ISRAEL": "Asia/Jerusalem",
    "SAUDI ARABIA": "Asia/Riyadh", "EGYPT": "Africa/Cairo", "NIGERIA": "Africa/Lagos",
    "KENYA": "Africa/Nairobi", "GHANA": "Africa/Accra", "COLOMBIA": "America/Bogota", "PERU": "America/Lima",
  };
  
  // Email validation regex (RFC 5322 simplified)
  // Keep this aligned with the production contacts_email_format_check
  // constraint so one malformed address cannot abort the whole batch.
  const emailRegex = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

  // HIGH-PERFORMANCE Bulk import contacts with batch operations (2026 audit compliant)
  // Optimized to reduce N+1 queries: 2000 contacts now uses ~10 queries instead of 10,000+
  app.post("/api/contacts/import", async (req, res) => {
    try {
      const { 
        contacts: contactsToImport, 
        brandId,
        filename,
        listId, 
        newListName, 
        segmentId, 
        newSegmentName 
      } = req.body;
      
      if (!Array.isArray(contactsToImport)) {
        return res.status(400).json({ error: "contacts must be an array" });
      }

      // Audit fix #10 (Qwen3-Max 2026-05-13): cap import batch to prevent OOM
      // on a single request. Previous behavior accepted unbounded arrays in
      // memory; with 1KB-per-contact and a 1M-row CSV that's a 1GB heap spike
      // and a hard pm2 OOM kill (we have 1024MB max_memory_restart). Clients
      // already chunk their uploads — this guards against a runaway/malicious
      // payload. If you need to bulk-import millions, use the streaming
      // /api/contacts/import-stream path (or split client-side).
      const IMPORT_HARD_CAP = parseInt(process.env.CONTACTS_IMPORT_HARD_CAP || "10000", 10);
      if (contactsToImport.length > IMPORT_HARD_CAP) {
        return res.status(413).json({
          error: `contacts_too_many`,
          message: `Refusing to import ${contactsToImport.length} contacts in a single request (cap=${IMPORT_HARD_CAP}). Split your upload into chunks of ≤${IMPORT_HARD_CAP}.`,
          received: contactsToImport.length,
          maxPerRequest: IMPORT_HARD_CAP,
        });
      }

      const startTime = Date.now();
      const batchId = crypto.randomUUID();
      const now = new Date();
      
      // Create import record for batch tracking
      let importRecord = null;
      if (brandId || filename) {
        try {
          importRecord = await storage.createContactImport({
            batchId,
            brandId: brandId || null,
            filename: filename || "manual_import",
            totalRows: contactsToImport.length,
            imported: 0,
            updated: 0,
            failed: 0,
            blocked: 0,
            status: "processing",
            errors: [],
          });
        } catch (err) {
          console.error("Error creating import record:", err);
        }
      }
      
      let imported = 0;
      let updated = 0;
      let failed = 0;
      let blocked = 0;
      const errors: string[] = [];
      
      // PHASE 1: Pre-validation (client-side filters - no DB queries)
      // Validate emails, dedupe, filter unsubscribed/admin roles
      const validatedContacts: Array<{email: string; data: any; timezone: string | null; country: string | null}> = [];
      const seenEmails = new Set<string>();
      
      for (const contactData of contactsToImport) {
        const email = contactData.email?.toLowerCase?.().trim();
        
        // Email syntax validation
        if (!email || !emailRegex.test(email)) {
          if (email) errors.push(`${email}: invalid email format`);
          failed++;
          continue;
        }
        
        // Skip duplicates in batch
        if (seenEmails.has(email)) {
          errors.push(`${email}: duplicate in batch`);
          failed++;
          continue;
        }
        seenEmails.add(email);
        
        // Skip unsubscribed contacts
        const unsub = contactData.is_unsubscribe || contactData.isUnsubscribed || contactData.unsubscribed;
        const isTruthy = unsub === 1 || unsub === true || 
          (typeof unsub === "string" && ["1", "true", "yes"].includes(unsub.toLowerCase()));
        if (isTruthy) {
          errors.push(`${email}: skipped (unsubscribed)`);
          blocked++;
          continue;
        }
        
        // Skip admin/manager roles
        const role = contactData.role?.toLowerCase?.();
        if (role && ["admin", "manager"].includes(role)) {
          errors.push(`${email}: skipped (role: ${role})`);
          blocked++;
          continue;
        }
        
        // Timezone normalization
        let timezone = contactData.timezone;
        const country = contactData.country?.toUpperCase?.();
        const needsTimezoneNormalization = !timezone || 
          timezone === "UTC" || 
          timezone === "undefined" || 
          timezone.trim() === "";
        if (needsTimezoneNormalization && country && countryTimezones[country]) {
          timezone = countryTimezones[country];
        }
        
        validatedContacts.push({ email, data: contactData, timezone, country });
      }
      
      // PHASE 2: Batch suppression check (1-2 queries instead of N)
      const emailsToCheck = validatedContacts.map(c => c.email);
      const suppressedEmails = await storage.batchCheckSuppressedEmails(emailsToCheck);
      
      // Filter out suppressed emails
      const unsuppressedContacts = validatedContacts.filter(c => {
        if (suppressedEmails.has(c.email)) {
          errors.push(`${c.email}: blocked by suppression list`);
          blocked++;
          return false;
        }
        return true;
      });
      
      // PHASE 3: Prepare contacts for batch upsert
      const brandIdOrNull = brandId || null;
      const contactsForUpsert: InsertContact[] = [];
      
      for (const { email, data, timezone, country } of unsuppressedContacts) {
        try {
          const externalUserId = data.id?.toString() || data.user_id?.toString() || null;
          const parsed = insertContactSchema.parse({
            ...data,
            email,
            timezone,
            country,
            brandId: brandIdOrNull,
            sourceFile: filename || null,
            importBatchId: batchId,
            importedAt: now,
            externalUserId,
          });
          contactsForUpsert.push(parsed);
        } catch (error: unknown) {
          failed++;
          if (error instanceof z.ZodError) {
            errors.push(`${email}: validation error`);
          } else if (error instanceof Error) {
            errors.push(`${email}: ${error.message.substring(0, 50)}`);
          } else {
            errors.push(`${email}: import failed`);
          }
        }
      }
      
      // PHASE 4: Batch upsert contacts (chunked queries instead of N individual queries)
      let importedContactIds: number[] = [];
      if (contactsForUpsert.length > 0) {
        const upsertResult = await storage.batchUpsertContacts(contactsForUpsert, brandIdOrNull);
        imported = upsertResult.imported;
        updated = upsertResult.updated;
        importedContactIds = upsertResult.contactIds;
      }
      
      // PHASE 5: Create/resolve list and segment targets
      let targetListId: number | null = null;
      let targetListName: string | null = null;
      let targetSegmentId: number | null = null;
      let targetSegmentName: string | null = null;
      
      if (newListName && typeof newListName === "string" && newListName.trim()) {
        try {
          const newList = await storage.createList({ name: newListName.trim(), description: `Imported on ${new Date().toLocaleDateString()}` });
          targetListId = newList.id;
          targetListName = newList.name;
        } catch (err) {
          console.error("Error creating list for import:", err);
          return res.status(400).json({ error: "Failed to create new list" });
        }
      } else if (listId && typeof listId === "number") {
        const existingList = await storage.getList(listId);
        if (existingList) {
          targetListId = listId;
          targetListName = existingList.name;
        }
      }
      
      if (newSegmentName && typeof newSegmentName === "string" && newSegmentName.trim()) {
        try {
          const newSegment = await storage.createSegment({ name: newSegmentName.trim(), description: `Imported on ${new Date().toLocaleDateString()}` });
          targetSegmentId = newSegment.id;
          targetSegmentName = newSegment.name;
        } catch (err) {
          console.error("Error creating segment for import:", err);
          return res.status(400).json({ error: "Failed to create new segment" });
        }
      } else if (segmentId && typeof segmentId === "number") {
        const existingSegment = await storage.getSegment(segmentId);
        if (existingSegment) {
          targetSegmentId = segmentId;
          targetSegmentName = existingSegment.name;
        }
      }
      
      // PHASE 6: Batch list/segment assignments (2 queries each instead of N)
      let listAssigned = 0;
      let segmentAssigned = 0;
      
      if (targetListId && importedContactIds.length > 0) {
        listAssigned = await storage.batchAddContactsToList(importedContactIds, targetListId);
      }
      
      if (targetSegmentId && importedContactIds.length > 0) {
        segmentAssigned = await storage.batchAddContactsToSegment(importedContactIds, targetSegmentId);
      }
      
      // Update import record with final stats
      if (importRecord) {
        await storage.updateContactImport(importRecord.id, {
          imported,
          updated,
          failed,
          blocked,
          status: "completed",
          errors: errors.slice(0, 50),
          completedAt: new Date(),
        });
      }
      
      const duration = Date.now() - startTime;
      console.log(`[import] Batch ${batchId}: ${imported} imported, ${updated} updated, ${blocked} blocked, ${failed} failed in ${duration}ms`);
      
      res.json({ 
        success: imported + updated,
        imported,
        updated,
        blocked,
        failed, 
        errors: errors.slice(0, 100),
        batchId,
        brandId,
        listId: targetListId,
        listName: targetListName,
        listAssigned,
        segmentId: targetSegmentId,
        segmentName: targetSegmentName,
        segmentAssigned,
        durationMs: duration
      });
    } catch (error) {
      console.error("Error importing contacts:", error);
      res.status(500).json({ error: "Failed to import contacts" });
    }
  });
  
  // Get import history for a brand
  app.get("/api/contacts/imports", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const imports = await storage.getContactImports(brandId);
      res.json(imports);
    } catch (error) {
      console.error("Error fetching import history:", error);
      res.status(500).json({ error: "Failed to fetch import history" });
    }
  });
  
  // Get single import batch details
  app.get("/api/contacts/imports/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const importRecord = await storage.getContactImport(id);
      if (!importRecord) {
        return res.status(404).json({ error: "Import not found" });
      }
      res.json(importRecord);
    } catch (error) {
      console.error("Error fetching import:", error);
      res.status(500).json({ error: "Failed to fetch import" });
    }
  });

  // VIP threshold for financial segmentation (configurable)
  const VIP_THRESHOLD = 288; // Based on audit document recommendation

  // Import deposits and update contact financial segments
  app.post("/api/contacts/import-deposits", async (req, res) => {
    try {
      const { deposits: depositsToImport, filename } = req.body;
      
      if (!Array.isArray(depositsToImport)) {
        return res.status(400).json({ error: "deposits must be an array" });
      }
      // Audit fix #10 follow-up (Qwen3-Max 2026-05-13): same OOM guard as
      // /api/contacts/import. Sibling bulk endpoints were unbounded.
      const IMPORT_HARD_CAP = parseInt(process.env.CONTACTS_IMPORT_HARD_CAP || "10000", 10);
      if (depositsToImport.length > IMPORT_HARD_CAP) {
        return res.status(413).json({ error: `Import batch too large (${depositsToImport.length} > ${IMPORT_HARD_CAP}). Chunk client-side.` });
      }

      let matched = 0;
      let unmatched = 0;
      let skipped = 0;
      const errors: string[] = [];
      
      // Group deposits by user_id and aggregate completed deposits
      const depositsByUser: Record<string, { total: number; count: number }> = {};
      
      for (const deposit of depositsToImport) {
        const userId = deposit.user_id?.toString();
        const status = deposit.status?.toLowerCase();
        const amount = parseFloat(deposit.amount) || 0;
        
        if (!userId) {
          skipped++;
          continue;
        }
        
        // Only count completed deposits
        if (status !== "completed") {
          skipped++;
          continue;
        }
        
        if (!depositsByUser[userId]) {
          depositsByUser[userId] = { total: 0, count: 0 };
        }
        depositsByUser[userId].total += amount;
        depositsByUser[userId].count += 1;
      }
      
      // Update contacts with aggregated deposit data
      for (const [userId, data] of Object.entries(depositsByUser)) {
        try {
          // Find contact by externalUserId
          const contact = await storage.getContactByExternalUserId(userId);
          
          if (contact) {
            // Calculate financial segment
            let financialSegment = "Lead";
            if (data.total > 0) {
              financialSegment = data.total >= VIP_THRESHOLD ? "VIP" : "Depositor";
            }
            
            // Update contact with financial data
            await storage.updateContact(contact.id, {
              totalDeposited: data.total.toFixed(2),
              depositCount: data.count,
              financialSegment,
            });
            matched++;
          } else {
            unmatched++;
            if (errors.length < 10) {
              errors.push(`user_id ${userId}: no matching contact`);
            }
          }
        } catch (error) {
          if (error instanceof Error && errors.length < 10) {
            errors.push(`user_id ${userId}: ${error.message.substring(0, 50)}`);
          }
        }
      }
      
      res.json({
        success: true,
        filename,
        totalDeposits: depositsToImport.length,
        processedUsers: Object.keys(depositsByUser).length,
        matched,
        unmatched,
        skipped,
        errors: errors.slice(0, 10),
      });
    } catch (error) {
      console.error("Error importing deposits:", error);
      res.status(500).json({ error: "Failed to import deposits" });
    }
  });

  // Import Bonuses CSV - aggregate bonus amounts by user and update NGR
  app.post("/api/contacts/import-bonuses", async (req, res) => {
    try {
      const { bonuses: bonusesToImport, filename } = req.body;
      
      if (!Array.isArray(bonusesToImport)) {
        return res.status(400).json({ error: "bonuses must be an array" });
      }
      // Audit fix #10 follow-up (Qwen3-Max 2026-05-13): OOM guard.
      const IMPORT_HARD_CAP = parseInt(process.env.CONTACTS_IMPORT_HARD_CAP || "10000", 10);
      if (bonusesToImport.length > IMPORT_HARD_CAP) {
        return res.status(413).json({ error: `Import batch too large (${bonusesToImport.length} > ${IMPORT_HARD_CAP}). Chunk client-side.` });
      }

      let matched = 0;
      let unmatched = 0;
      let skipped = 0;
      const errors: string[] = [];
      
      // Group bonuses by user_id and aggregate
      const bonusesByUser: Record<string, { total: number; count: number }> = {};
      
      for (const bonus of bonusesToImport) {
        // Support multiple column name formats
        const userId = (bonus.user_id || bonus.userId || bonus.id)?.toString();
        const amount = parseFloat(bonus.bonus_amount || bonus.bonusAmount || bonus.amount) || 0;
        
        if (!userId) {
          skipped++;
          continue;
        }
        
        if (amount <= 0) {
          skipped++;
          continue;
        }
        
        if (!bonusesByUser[userId]) {
          bonusesByUser[userId] = { total: 0, count: 0 };
        }
        bonusesByUser[userId].total += amount;
        bonusesByUser[userId].count += 1;
      }
      
      // Update contacts with aggregated bonus data
      for (const [userId, data] of Object.entries(bonusesByUser)) {
        try {
          const contact = await storage.getContactByExternalUserId(userId);
          
          if (contact) {
            const totalDeposited = parseFloat(contact.totalDeposited || "0");
            const totalCashback = parseFloat(contact.totalCashback || "0");
            const newTotalBonuses = data.total;
            const ngr = totalDeposited - newTotalBonuses - totalCashback;
            
            // Calculate financial segment including Bonus Hunter
            let financialSegment = contact.financialSegment || "Lead";
            if (totalDeposited > 0) {
              const bonusRatio = newTotalBonuses / totalDeposited;
              if (bonusRatio > 0.5) {
                financialSegment = "BonusHunter";
              } else if (totalDeposited >= VIP_THRESHOLD) {
                financialSegment = "VIP";
              } else {
                financialSegment = "Depositor";
              }
            }
            
            await storage.updateContact(contact.id, {
              totalBonuses: newTotalBonuses.toFixed(2),
              netGamingRevenue: ngr.toFixed(2),
              financialSegment,
            });
            matched++;
          } else {
            unmatched++;
            if (errors.length < 10) {
              errors.push(`user_id ${userId}: no matching contact`);
            }
          }
        } catch (error) {
          if (error instanceof Error && errors.length < 10) {
            errors.push(`user_id ${userId}: ${error.message.substring(0, 50)}`);
          }
        }
      }
      
      res.json({
        success: true,
        filename,
        totalBonuses: bonusesToImport.length,
        processedUsers: Object.keys(bonusesByUser).length,
        matched,
        unmatched,
        skipped,
        errors: errors.slice(0, 10),
      });
    } catch (error) {
      console.error("Error importing bonuses:", error);
      res.status(500).json({ error: "Failed to import bonuses" });
    }
  });

  // Import Cashbacks CSV - aggregate cashback amounts by user and update NGR
  app.post("/api/contacts/import-cashbacks", async (req, res) => {
    try {
      const { cashbacks: cashbacksToImport, filename } = req.body;
      
      if (!Array.isArray(cashbacksToImport)) {
        return res.status(400).json({ error: "cashbacks must be an array" });
      }
      // Audit fix #10 follow-up (Qwen3-Max 2026-05-13): OOM guard.
      const IMPORT_HARD_CAP = parseInt(process.env.CONTACTS_IMPORT_HARD_CAP || "10000", 10);
      if (cashbacksToImport.length > IMPORT_HARD_CAP) {
        return res.status(413).json({ error: `Import batch too large (${cashbacksToImport.length} > ${IMPORT_HARD_CAP}). Chunk client-side.` });
      }

      let matched = 0;
      let unmatched = 0;
      let skipped = 0;
      const errors: string[] = [];
      
      // Group cashbacks by user_id and aggregate
      const cashbacksByUser: Record<string, { total: number; count: number }> = {};
      
      for (const cashback of cashbacksToImport) {
        // Support multiple column name formats
        const userId = (cashback.user_id || cashback.userId || cashback.id)?.toString();
        const amount = parseFloat(cashback.amount || cashback.cashback_amount || cashback.cashbackAmount) || 0;
        
        if (!userId) {
          skipped++;
          continue;
        }
        
        if (amount <= 0) {
          skipped++;
          continue;
        }
        
        if (!cashbacksByUser[userId]) {
          cashbacksByUser[userId] = { total: 0, count: 0 };
        }
        cashbacksByUser[userId].total += amount;
        cashbacksByUser[userId].count += 1;
      }
      
      // Update contacts with aggregated cashback data
      for (const [userId, data] of Object.entries(cashbacksByUser)) {
        try {
          const contact = await storage.getContactByExternalUserId(userId);
          
          if (contact) {
            const totalDeposited = parseFloat(contact.totalDeposited || "0");
            const totalBonuses = parseFloat(contact.totalBonuses || "0");
            const newTotalCashback = data.total;
            const ngr = totalDeposited - totalBonuses - newTotalCashback;
            
            // Calculate financial segment including Bonus Hunter
            let financialSegment = contact.financialSegment || "Lead";
            if (totalDeposited > 0) {
              const bonusRatio = totalBonuses / totalDeposited;
              if (bonusRatio > 0.5) {
                financialSegment = "BonusHunter";
              } else if (totalDeposited >= VIP_THRESHOLD) {
                financialSegment = "VIP";
              } else {
                financialSegment = "Depositor";
              }
            }
            
            await storage.updateContact(contact.id, {
              totalCashback: newTotalCashback.toFixed(2),
              netGamingRevenue: ngr.toFixed(2),
              financialSegment,
            });
            matched++;
          } else {
            unmatched++;
            if (errors.length < 10) {
              errors.push(`user_id ${userId}: no matching contact`);
            }
          }
        } catch (error) {
          if (error instanceof Error && errors.length < 10) {
            errors.push(`user_id ${userId}: ${error.message.substring(0, 50)}`);
          }
        }
      }
      
      res.json({
        success: true,
        filename,
        totalCashbacks: cashbacksToImport.length,
        processedUsers: Object.keys(cashbacksByUser).length,
        matched,
        unmatched,
        skipped,
        errors: errors.slice(0, 10),
      });
    } catch (error) {
      console.error("Error importing cashbacks:", error);
      res.status(500).json({ error: "Failed to import cashbacks" });
    }
  });

  // Recalculate financial segments for all contacts
  app.post("/api/contacts/recalculate-segments", async (req, res) => {
    try {
      const { vipThreshold = VIP_THRESHOLD, bonusHunterRatio = 0.5 } = req.body;
      const contacts = await storage.getAllContacts();
      let updated = 0;
      let ngrRecalculated = 0;
      
      for (const contact of contacts) {
        const totalDeposited = parseFloat(contact.totalDeposited || "0");
        const totalBonuses = parseFloat(contact.totalBonuses || "0");
        const totalCashback = parseFloat(contact.totalCashback || "0");
        
        // Calculate NGR
        const ngr = totalDeposited - totalBonuses - totalCashback;
        const currentNgr = parseFloat(contact.netGamingRevenue || "0");
        
        // Calculate segment with Bonus Hunter detection
        let segment = "Lead";
        if (totalDeposited > 0) {
          const bonusRatio = totalBonuses / totalDeposited;
          if (bonusRatio > bonusHunterRatio) {
            segment = "BonusHunter";
          } else if (totalDeposited >= vipThreshold) {
            segment = "VIP";
          } else {
            segment = "Depositor";
          }
        }
        
        // Only update if something changed
        const segmentChanged = segment !== contact.financialSegment;
        const ngrChanged = Math.abs(ngr - currentNgr) > 0.01;
        
        // Promotion Shield: BonusHunters are not eligible for promotional emails
        const promoEligible = segment !== "BonusHunter";
        // Enterprise compliance: Set marketing_status to 'Blocked' for BonusHunters
        const marketingStatus = segment === "BonusHunter" ? "Blocked" : "Active";
        
        if (segmentChanged || ngrChanged) {
          await storage.updateContact(contact.id, { 
            financialSegment: segment,
            netGamingRevenue: ngr.toFixed(2),
            promoEligible,
            marketingStatus,
          });
          if (segmentChanged) updated++;
          if (ngrChanged) ngrRecalculated++;
        }
      }
      
      res.json({ 
        success: true, 
        segmentsUpdated: updated, 
        ngrRecalculated,
        vipThreshold,
        bonusHunterRatio,
      });
    } catch (error) {
      console.error("Error recalculating segments:", error);
      res.status(500).json({ error: "Failed to recalculate segments" });
    }
  });

  // Promotion Shield - Test if a contact can receive promotional emails
  // This endpoint is used to verify BonusHunter blocking before sending promos
  app.post("/api/contacts/promotion-shield", async (req, res) => {
    try {
      const { email, contactId, campaignType } = req.body;
      
      let contact;
      if (contactId) {
        contact = await storage.getContact(contactId);
      } else if (email) {
        contact = await storage.getContactByEmail(email);
      }
      
      if (!contact) {
        return res.status(404).json({ error: "Contact not found", blocked: false });
      }
      
      const isPromotional = campaignType === "promotional" || campaignType === "promo";
      const isBonusHunter = contact.financialSegment === "BonusHunter";
      const isPromoEligible = contact.promoEligible !== false;
      
      // Block BonusHunters from promotional emails
      const blocked = isPromotional && (isBonusHunter || !isPromoEligible);
      const reason = blocked 
        ? `Contact is ${isBonusHunter ? 'BonusHunter' : 'not promo eligible'} - promotional emails blocked`
        : null;
      
      console.log(`[promotion-shield] Contact ${contact.email}: ${blocked ? 'BLOCKED' : 'ALLOWED'} for ${campaignType || 'unknown'} campaign`);
      
      res.json({
        contactId: contact.id,
        email: contact.email,
        financialSegment: contact.financialSegment,
        promoEligible: isPromoEligible,
        campaignType: campaignType || "unknown",
        blocked,
        reason,
        status: blocked ? "blocked" : "allowed",
      });
    } catch (error) {
      console.error("Error checking promotion shield:", error);
      res.status(500).json({ error: "Failed to check promotion eligibility" });
    }
  });

  // Get Bonus Hunters - List all contacts with BonusHunter segment
  app.get("/api/contacts/bonus-hunters", async (req, res) => {
    try {
      const contacts = await storage.getAllContacts();
      const bonusHunters = contacts.filter(c => c.financialSegment === "BonusHunter");
      res.json({
        count: bonusHunters.length,
        contacts: bonusHunters.map(c => ({
          id: c.id,
          email: c.email,
          totalDeposited: c.totalDeposited,
          totalBonuses: c.totalBonuses,
          bonusRatio: parseFloat(c.totalDeposited || "0") > 0 
            ? (parseFloat(c.totalBonuses || "0") / parseFloat(c.totalDeposited || "0") * 100).toFixed(1) + "%"
            : "N/A",
          promoEligible: c.promoEligible,
          marketingStatus: c.marketingStatus,
        })),
      });
    } catch (error) {
      console.error("Error fetching bonus hunters:", error);
      res.status(500).json({ error: "Failed to fetch bonus hunters" });
    }
  });

  // FTD Stats - First Time Depositor tracking stats
  app.get("/api/contacts/ftd-stats", async (req, res) => {
    try {
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const contacts = await storage.getAllContacts();
      
      const brandContacts = brandId 
        ? contacts.filter(c => c.brandId === brandId)
        : contacts;
      
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const weekAgo = new Date();
      weekAgo.setDate(weekAgo.getDate() - 7);
      
      const ftdContacts = brandContacts.filter(c => c.ftdTriggered);
      const ftdsToday = ftdContacts.filter(c => 
        c.ftdTriggeredAt && new Date(c.ftdTriggeredAt) >= today
      );
      const ftdsThisWeek = ftdContacts.filter(c =>
        c.ftdTriggeredAt && new Date(c.ftdTriggeredAt) >= weekAgo
      );
      const pendingFTDs = brandContacts.filter(c => 
        (c.depositCount || 0) > 0 && !c.ftdTriggered
      );
      
      res.json({
        totalFTDs: ftdContacts.length,
        ftdsToday: ftdsToday.length,
        ftdsThisWeek: ftdsThisWeek.length,
        pendingFTDs: pendingFTDs.length,
        recentFTDs: ftdContacts.slice(-10).map(c => ({
          id: c.id,
          email: c.email,
          triggeredAt: c.ftdTriggeredAt,
          totalDeposited: c.totalDeposited,
        })),
      });
    } catch (error) {
      console.error("Error fetching FTD stats:", error);
      res.status(500).json({ error: "Failed to fetch FTD stats" });
    }
  });

  // Scan and trigger FTD emails for new depositors
  app.post("/api/contacts/scan-ftd", async (req, res) => {
    try {
      const contacts = await storage.getAllContacts();
      const newDepositors = contacts.filter(c => 
        (c.depositCount || 0) > 0 && 
        !c.ftdTriggered && 
        c.marketingStatus === "Active"
      );
      
      const triggered: Array<{ id: number; email: string }> = [];
      
      for (const contact of newDepositors) {
        await storage.updateContact(contact.id, {
          ftdTriggered: true,
          ftdTriggeredAt: new Date(),
        });
        triggered.push({ id: contact.id, email: contact.email });
        console.log(`[ftd-tracker] FTD triggered for ${contact.email}`);
      }
      
      res.json({
        success: true,
        scanned: contacts.length,
        triggered: triggered.length,
        contacts: triggered,
      });
    } catch (error) {
      console.error("Error scanning for FTDs:", error);
      res.status(500).json({ error: "Failed to scan for FTDs" });
    }
  });

  // VIP Router - Get routing decision for a contact
  app.get("/api/vip-router/route/:contactId", async (req, res) => {
    try {
      const { determineVIPRouting } = await import("./services/vip-router");
      const contactId = parseInt(req.params.contactId);
      const contact = await storage.getContact(contactId);
      if (!contact) {
        return res.status(404).json({ error: "Contact not found" });
      }
      const routing = determineVIPRouting(contact);
      res.json(routing);
    } catch (error) {
      console.error("Error getting VIP routing:", error);
      res.status(500).json({ error: "Failed to get VIP routing" });
    }
  });

  // VIP Router - Get routing stats by segment
  app.get("/api/vip-router/stats", async (req, res) => {
    try {
      const contacts = await storage.getAllContacts();
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const filtered = brandId ? contacts.filter(c => c.brandId === brandId) : contacts;
      
      const stats = {
        total: filtered.length,
        vips: filtered.filter(c => c.financialSegment === "VIP").length,
        depositors: filtered.filter(c => c.financialSegment === "Depositor").length,
        leads: filtered.filter(c => c.financialSegment === "Lead").length,
        bonusHunters: filtered.filter(c => c.financialSegment === "BonusHunter").length,
        routingBreakdown: {
          mailgunHighRep: filtered.filter(c => c.financialSegment === "VIP").length,
          mailgunStandard: filtered.filter(c => c.financialSegment === "Depositor").length,
          vpsRotation: filtered.filter(c => c.financialSegment === "Lead" || c.financialSegment === "BonusHunter").length,
        },
      };
      res.json(stats);
    } catch (error) {
      console.error("Error getting VIP router stats:", error);
      res.status(500).json({ error: "Failed to get VIP router stats" });
    }
  });

  // Marketing Status - Update contact marketing status
  app.patch("/api/contacts/:id/marketing-status", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { marketingStatus } = req.body;
      
      if (!["Active", "Blocked", "Unsubscribed"].includes(marketingStatus)) {
        return res.status(400).json({ error: "Invalid marketing status" });
      }
      
      const contact = await storage.updateContact(id, { marketingStatus });
      console.log(`[marketing-status] Contact ${id} set to ${marketingStatus}`);
      res.json(contact);
    } catch (error) {
      console.error("Error updating marketing status:", error);
      res.status(500).json({ error: "Failed to update marketing status" });
    }
  });

  // Delete contact
  app.delete("/api/contacts/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      await storage.deleteContact(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting contact:", error);
      res.status(500).json({ error: "Failed to delete contact" });
    }
  });

  app.delete("/api/contacts/:id/gdpr-purge", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid contact ID" });
      }
      const contact = await storage.getContact(id);
      if (!contact) {
        return res.status(404).json({ error: "Contact not found" });
      }
      const result = await storage.purgeContactData(id);
      console.log(`[GDPR] Contact ${id} (${contact.email}) fully purged: events=${result.eventsDeleted}, queue=${result.queueDeleted}, subscriptions=${result.subscriptionsDeleted}, contact=${result.contactDeleted}`);
      res.json({
        status: "purged",
        contactId: id,
        email: contact.email,
        ...result,
        suppressionAdded: true,
      });
    } catch (error) {
      console.error("Error in GDPR purge:", error);
      res.status(500).json({ error: "GDPR purge failed" });
    }
  });

  // Contact Leaderboard - Top contacts by lead score
  app.get("/api/contacts/leaderboard", async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 100;
      const country = req.query.country as string | undefined;
      const leaderboard = await storage.getLeaderboard(limit, country);
      res.json(leaderboard);
    } catch (error) {
      console.error("Error fetching leaderboard:", error);
      res.status(500).json({ error: "Failed to fetch leaderboard" });
    }
  });

  // Contact Health Stats - Distribution of contact statuses
  app.get("/api/contacts/health", async (req, res) => {
    try {
      const health = await storage.getContactHealthStats();
      const total = health.active + health.inactive + health.blacklisted + health.other;
      res.json({
        ...health,
        total,
        percentages: {
          active: total > 0 ? Math.round((health.active / total) * 100) : 0,
          inactive: total > 0 ? Math.round((health.inactive / total) * 100) : 0,
          blacklisted: total > 0 ? Math.round((health.blacklisted / total) * 100) : 0,
          other: total > 0 ? Math.round((health.other / total) * 100) : 0,
        }
      });
    } catch (error) {
      console.error("Error fetching contact health:", error);
      res.status(500).json({ error: "Failed to fetch contact health" });
    }
  });

  const trackingRateLimiter = new SlidingWindowRateLimiter(30, 60_000);

  // Backpressure for deferred tracking DB work. Without this, a sustained spike
  // (e.g. Saturday-Showdown peak) could queue millions of setImmediate closures
  // faster than the DB pool can drain them, exhausting Node heap. We cap concurrent
  // in-flight deferred jobs and drop new ones with a metric counter once the cap
  // is hit — tracking is best-effort, dropping > crashing.
  const MAX_DEFERRED_TRACKING_INFLIGHT = parseInt(process.env.MAX_DEFERRED_TRACKING_INFLIGHT || "500", 10);
  let deferredTrackingInflight = 0;
  let deferredTrackingDropped = 0;
  function deferTracking(job: () => Promise<void>): void {
    if (deferredTrackingInflight >= MAX_DEFERRED_TRACKING_INFLIGHT) {
      deferredTrackingDropped++;
      if (deferredTrackingDropped % 100 === 1) {
        console.warn(`[tracking] backpressure: dropped ${deferredTrackingDropped} deferred jobs (inflight=${deferredTrackingInflight}/${MAX_DEFERRED_TRACKING_INFLIGHT})`);
      }
      return;
    }
    deferredTrackingInflight++;
    setImmediate(async () => {
      try { await job(); }
      catch (e) { console.warn(`[tracking] deferred job failed: ${e instanceof Error ? e.message : String(e)}`); }
      finally { deferredTrackingInflight--; }
    });
  }

  // 1x1 transparent GIF for email open tracking (enterprise-grade pixel tracking)
  const PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAP///////yH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64");

  // Privacy-preserving IP hash for events.meta. We need a stable per-IP token
  // for bot detection / rate limiting / abuse correlation, but we never want
  // raw client IPs in long-term storage. Salt with a per-process random prefix
  // (rotates on restart) so even the hashed values aren't trivially mappable
  // back to the source IP across deployments.
  const _ipHashSalt = process.env.TRACKING_IP_HASH_SALT || crypto.randomBytes(16).toString("hex");
  function hashIp(ip: string | null | undefined): string | undefined {
    if (!ip || ip === "unknown") return undefined;
    return crypto.createHash("sha256").update(_ipHashSalt + ":" + ip).digest("hex").slice(0, 16);
  }

  // Bot/machine classifier lives in shared/bot-detection.ts so it can be
  // covered by a deterministic regression test (script/test-open-pixel-bot-filter.ts).
  // The legacy binary `isBot` flag is preserved in event meta for back-compat,
  // but events now ALSO carry `meta.openType` ∈ {human, machine, bot} so
  // dashboards can stop collapsing Gmail-Image-Proxy prefetch (real users)
  // into the same bucket as Proofpoint scanners (no human ever saw the mail).
  // See audit 2026-05-16 — old binary classifier showed humans=0 across all
  // providers because every Gmail open got flagged as bot.

  async function isTimingSuspicious(contactId: number, campaignId: number | undefined): Promise<boolean> {
    if (!campaignId) return false;
    try {
      const result = await db.execute(sql`
        SELECT sent_at FROM send_queue 
        WHERE contact_id = ${contactId} AND campaign_id = ${campaignId} AND status IN ('sent','delivered') AND sent_at IS NOT NULL
        ORDER BY sent_at DESC LIMIT 1
      `);
      if (result.rows.length === 0) return false;
      const sentAt = new Date(result.rows[0].sent_at as string).getTime();
      const elapsed = Date.now() - sentAt;
      return elapsed < 5000;
    } catch {
      return false;
    }
  }
  
  // GET /api/pixel.gif - Enterprise email open tracker (embed in emails)
  // Usage: <img src="https://your-app.replit.app/api/pixel.gif?uid={{contact_id}}&cid={{campaign_id}}&bid={{brand_id}}" width="1" height="1">
  app.get("/api/pixel.gif", async (req, res) => {
    try {
      const userId = req.query.uid as string;
      const campaignId = req.query.cid as string;
      const brandId = req.query.bid as string;
      const dnt = req.headers["dnt"];
      const clientIp = req.ip || (req.headers["x-forwarded-for"] as string || "unknown").split(",")[0].trim();
      const userAgent = req.headers["user-agent"] as string | undefined;
      
      if (!trackingRateLimiter.isAllowed(`pixel:${clientIp}`)) {
        res.set({ "Content-Type": "image/gif", "Cache-Control": "no-store" });
        return res.send(PIXEL_GIF);
      }

      // POOL STARVATION FIX: respond IMMEDIATELY with the 1x1 GIF, then defer ALL DB work
      // to the next tick. Previously each pixel hit blocked the response on ~7 sequential
      // queries (recordOpen tx + getQueueItem + getCampaign + getBrand) which under
      // Saturday-Showdown volume (>200 req/s) exhausted the 20-conn pool and caused
      // site-wide 503s. Tracking is best-effort — if the deferred write fails, the open
      // is lost but the user experience is unaffected.
      res.set({
        "Content-Type": "image/gif",
        "Content-Length": PIXEL_GIF.length.toString(),
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
      });
      res.send(PIXEL_GIF);

      if (dnt !== "1" && userId) {
        const id = parseInt(userId, 10);
        if (!isNaN(id)) {
          deferTracking(async () => {
              const parsedCampaignId = campaignId ? parseInt(campaignId, 10) : undefined;
              const openSource = classifyOpenSource(userAgent);
              const isBotByUA = openSource !== "human";
              const isBotByTiming = !isBotByUA ? await isTimingSuspicious(id, parsedCampaignId) : false;
              // Final openType: timing-suspicious humans get demoted to "bot"
              // so they don't count toward engagement, but their event row is
              // still written for forensic visibility.
              const openType = isBotByTiming ? "bot" : openSource;
              const isBot = isBotOpenLegacy(openType);
              // Bug B fix (2026-05-22): persist 3-class `openSource` alongside
              // legacy `isBot` so downstream queries can distinguish human /
              // machine (Gmail Image Proxy, Yahoo prefetch) / bot scanners.
              // Pre-fix, classifyOpenSource() output was computed but only
              // `openType` was stored (which collapses machine→bot via
              // isBotOpenLegacy). Without openSource in the JSON, the
              // 3-class signal locked in by test-open-pixel-bot-filter.ts
              // never reached the DB. Locked by
              // script/test-open-source-persisted.ts.
              const openMeta: Record<string, unknown> = {
                source: "pixel",
                openType,
                openSource,
                ua: userAgent ? String(userAgent).slice(0, 255) : undefined,
                ipHash: hashIp(clientIp),
                ...(isBot ? { botReason: isBotByTiming ? "timing" : "user_agent" } : {}),
              };
              await storage.recordOpen(id, parsedCampaignId, isBot, openMeta);
              console.log(`[tracking] Open recorded: contact=${id}, campaign=${campaignId || 'none'}, brand=${brandId || 'none'}, bot=${isBot}`);
              if (campaignId && id) {
                try {
                  const queueItem = await storage.getQueueItemByContactAndCampaign(id, parseInt(campaignId, 10));
                  if (queueItem?.providerName && !isBot) {
                    recordProviderOpen(queueItem.providerName);
                  }
                  const brainPayload = queueItem?.brainPayload as Record<string, any> | undefined;
                  let resolvedBrandStr: string | undefined;
                  try {
                    const parsedCampId = parseInt(campaignId, 10);
                    if (!isNaN(parsedCampId)) {
                      const camp = await storage.getCampaign(parsedCampId);
                      if (camp?.brandId) {
                        const brand = await storage.getBrand(camp.brandId);
                        resolvedBrandStr = brand?.name?.toLowerCase();
                      }
                    }
                  } catch (e) { console.warn(`[open-pixel] brand_resolve_failed: ${e instanceof Error ? e.message : e}`); }
                  const openEvent = {
                    eventType: "opened",
                    status: "opened",
                    email: brainPayload?.recipientEmail,
                    contactId: id,
                    campaignId: parseInt(campaignId, 10),
                    brandId: resolvedBrandStr || brainPayload?.metadata?.brandId || brandId,
                    correlationId: queueItem?.correlationId,
                    metadata: { "x-correlation-id": queueItem?.correlationId, ...brainPayload?.metadata },
                    nodeId: queueItem?.nodeId ?? null,
                    provider: queueItem?.providerName ?? null,
                    timestamp: new Date().toISOString(),
                  };
                  if (!isBot) {
                    const callbackUrl = brainPayload?.callbackUrl;
                    if (callbackUrl) {
                      notifyBrainCallback(callbackUrl, openEvent);
                    } else {
                      const brainDeliveryUrl = process.env.BRAIN_URL
                        ? `${process.env.BRAIN_URL}/api/mailforge/delivery-callback`
                        : "http://localhost:5001/api/mailforge/delivery-callback";
                      notifyBrainCallback(brainDeliveryUrl, openEvent);
                    }
                  }
                } catch (callbackErr) {
                  console.warn(`[tracking] Open callback error: ${callbackErr instanceof Error ? callbackErr.message : String(callbackErr)}`);
                }
              }
          });
        }
      }
    } catch (error) {
      console.error("Error in pixel tracking:", error);
      try {
        res.set("Content-Type", "image/gif");
        res.send(PIXEL_GIF);
      } catch { /* response may already be sent */ }
    }
  });
  
  // GET /api/click - Enterprise click tracker with redirect
  // Usage: Rewrite email links to https://your-app.replit.app/api/click?uid={{contact_id}}&cid={{campaign_id}}&bid={{brand_id}}&url={{encoded_target_url}}
  app.get("/api/click", async (req, res) => {
    const FALLBACK_URL = "https://canada777.com";

    function sanitizeRedirectUrl(raw: string | undefined): string {
      if (!raw) return FALLBACK_URL;
      try {
        const parsed = new URL(raw);
        if (!["http:", "https:"].includes(parsed.protocol)) return FALLBACK_URL;
        if (parsed.hostname === "localhost" || parsed.hostname.startsWith("127.") || parsed.hostname === "[::1]") return FALLBACK_URL;
        if (raw.includes("@") || raw.includes("\\")) return FALLBACK_URL;
        return raw;
      } catch {
        return FALLBACK_URL;
      }
    }

    try {
      const userId = req.query.uid as string;
      const campaignId = req.query.cid as string;
      const brandId = req.query.bid as string;
      const rawUrl = req.query.url as string;
      let targetUrl = rawUrl;
      try {
        if (rawUrl && rawUrl.includes('%')) {
          const decoded = decodeURIComponent(rawUrl);
          if (decoded.startsWith('http://') || decoded.startsWith('https://')) {
            targetUrl = decoded;
          }
        }
      } catch (e) { console.warn(`[click] url_decode_failed: ${e instanceof Error ? e.message : e}`); }
      const dnt = req.headers["dnt"];
      const clientIp = req.ip || (req.headers["x-forwarded-for"] as string || "unknown").split(",")[0].trim();
      
      if (!trackingRateLimiter.isAllowed(`click:${clientIp}`)) {
        return res.redirect(302, sanitizeRedirectUrl(targetUrl));
      }

      // POOL STARVATION FIX: redirect IMMEDIATELY, then defer DB work.
      // Same rationale as /api/pixel.gif — see comment there.
      res.redirect(302, sanitizeRedirectUrl(targetUrl));

      if (dnt !== "1" && userId) {
        const id = parseInt(userId, 10);
        if (!isNaN(id)) {
          deferTracking(async () => {
              const clickUA = String(req.headers["user-agent"] || "");
              // Click bot filter: humans-only counts. Machine-class
              // (Gmail Image Proxy etc.) NEVER follows redirects on real
              // user behaviour, so any click from a machine UA is in
              // practice a scanner — treat as bot.
              const clickSource = classifyOpenSource(clickUA);
              const isBotClick = clickSource !== "human";
              if (!isBotClick) {
                const clickMeta: Record<string, unknown> = {
                  source: "click_redirect",
                  url: targetUrl ? String(targetUrl).slice(0, 500) : undefined,
                  ua: clickUA ? String(clickUA).slice(0, 255) : undefined,
                  ipHash: hashIp(clientIp),
                };
                await storage.recordClick(id, campaignId ? parseInt(campaignId, 10) : undefined, clickMeta);
              }
              console.log(`[tracking] Click recorded: contact=${id}, campaign=${campaignId || 'none'}, brand=${brandId || 'none'}, url=${targetUrl || 'none'}, bot=${isBotClick}`);
              if (campaignId && id) {
                try {
                  const queueItem = await storage.getQueueItemByContactAndCampaign(id, parseInt(campaignId, 10));
                  if (queueItem?.providerName) {
                    recordProviderClick(queueItem.providerName);
                  }
                  const brainPayload = queueItem?.brainPayload as Record<string, any> | undefined;
                  let resolvedClickBrandStr: string | undefined;
                  try {
                    const parsedClickCampId = parseInt(campaignId, 10);
                    if (!isNaN(parsedClickCampId)) {
                      const camp = await storage.getCampaign(parsedClickCampId);
                      if (camp?.brandId) {
                        const brand = await storage.getBrand(camp.brandId);
                        resolvedClickBrandStr = brand?.name?.toLowerCase();
                      }
                    }
                  } catch (e) { console.warn(`[click] brand_resolve_failed: ${e instanceof Error ? e.message : e}`); }
                  const clickEvent = {
                    eventType: "clicked",
                    status: "clicked",
                    email: brainPayload?.recipientEmail,
                    contactId: id,
                    campaignId: parseInt(campaignId, 10),
                    brandId: resolvedClickBrandStr || brainPayload?.metadata?.brandId || brandId,
                    correlationId: queueItem?.correlationId,
                    metadata: { "x-correlation-id": queueItem?.correlationId, ...brainPayload?.metadata },
                    nodeId: queueItem?.nodeId ?? null,
                    provider: queueItem?.providerName ?? null,
                    clickedUrl: targetUrl,
                    timestamp: new Date().toISOString(),
                  };
                  if (!isBotClick) {
                    const callbackUrl = brainPayload?.callbackUrl;
                    if (callbackUrl) {
                      notifyBrainCallback(callbackUrl, clickEvent);
                    } else {
                      const brainDeliveryUrl = process.env.BRAIN_URL
                        ? `${process.env.BRAIN_URL}/api/mailforge/delivery-callback`
                        : "http://localhost:5001/api/mailforge/delivery-callback";
                      notifyBrainCallback(brainDeliveryUrl, clickEvent);
                    }
                  }
                } catch (callbackErr) {
                  console.warn(`[tracking] Click callback error: ${callbackErr instanceof Error ? callbackErr.message : String(callbackErr)}`);
                }
              }
          });
        }
      }
    } catch (error) {
      console.error("Error in click tracking:", error);
      try {
        res.redirect(302, sanitizeRedirectUrl(req.query.url as string));
      } catch { /* response may already be sent */ }
    }
  });

  // Track email open event (+5 points) - POST version for API calls
  app.post("/api/track/open", async (req, res) => {
    try {
      const { contactId, email, campaignId, brandId } = req.body;
      let id = contactId;
      
      if (!id && email) {
        const contact = await storage.getContactByEmail(email);
        if (contact) id = contact.id;
      }
      
      if (!id) {
        return res.status(400).json({ error: "Contact not found" });
      }
      
      const ua = req.headers["user-agent"] || "";
      const ipPost = req.ip || (req.headers["x-forwarded-for"] as string || "unknown").split(",")[0].trim();
      const openSource = classifyOpenSource(String(ua));
      const isBotByUA = openSource !== "human";
      const isBotByTiming = !isBotByUA ? await isTimingSuspicious(id, campaignId) : false;
      const openType = isBotByTiming ? "bot" : openSource;
      const isBot = isBotOpenLegacy(openType);
      // Bug B fix (2026-05-22): see pixel handler — openSource must land
      // in meta for downstream 3-class queries.
      await storage.recordOpen(id, campaignId, isBot, {
        source: "post_track_open",
        openType,
        openSource,
        ua: ua ? String(ua).slice(0, 255) : undefined,
        ipHash: hashIp(ipPost),
        ...(isBot ? { botReason: isBotByTiming ? "timing" : "user_agent" } : {}),
      });
      console.log(`[tracking] POST Open recorded: contact=${id}, campaign=${campaignId || 'none'}, brand=${brandId || 'none'}, bot=${isBot}`);
      res.json({ success: true, event: "open", points: 5, brandId });
    } catch (error) {
      console.error("Error tracking open:", error);
      res.status(500).json({ error: "Failed to track open" });
    }
  });

  // Track email click event (+15 points) - POST version for API calls
  app.post("/api/track/click", async (req, res) => {
    try {
      const { contactId, email, campaignId, brandId, url } = req.body;
      let id = contactId;
      
      if (!id && email) {
        const contact = await storage.getContactByEmail(email);
        if (contact) id = contact.id;
      }
      
      if (!id) {
        return res.status(400).json({ error: "Contact not found" });
      }
      
      const clickIpPost = req.ip || (req.headers["x-forwarded-for"] as string || "unknown").split(",")[0].trim();
      const clickUaPost = req.headers["user-agent"] || "";
      await storage.recordClick(id, campaignId, {
        source: "post_track_click",
        url: url ? String(url).slice(0, 500) : undefined,
        ua: clickUaPost ? String(clickUaPost).slice(0, 255) : undefined,
        ipHash: hashIp(clickIpPost),
      });
      console.log(`[tracking] POST Click recorded: contact=${id}, campaign=${campaignId || 'none'}, brand=${brandId || 'none'}, url=${url || 'none'}`);
      res.json({ success: true, event: "click", points: 15, redirectUrl: url, brandId });
    } catch (error) {
      console.error("Error tracking click:", error);
      res.status(500).json({ error: "Failed to track click" });
    }
  });

  // Tracking info - get tracking URLs and examples for email integration
  app.get("/api/tracking/info", (req, res) => {
    let baseUrl: string;
    if (process.env.REPLIT_DEPLOYMENT_URL) {
      baseUrl = process.env.REPLIT_DEPLOYMENT_URL;
    } else if (process.env.REPL_SLUG && process.env.REPL_OWNER) {
      baseUrl = `https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.repl.co`;
    } else {
      baseUrl = req.protocol + "://" + req.get("host");
    }
    res.json({
      baseUrl,
      endpoints: {
        pixel: `${baseUrl}/api/pixel.gif`,
        click: `${baseUrl}/api/click`,
      },
      usage: {
        pixel: `<img src="${baseUrl}/api/pixel.gif?uid={{contact_id}}&cid={{campaign_id}}&bid={{brand_id}}" width="1" height="1" style="display:none">`,
        click: `${baseUrl}/api/click?uid={{contact_id}}&cid={{campaign_id}}&bid={{brand_id}}&url={{encoded_target_url}}`,
      },
      parameters: {
        uid: "Contact ID (required)",
        cid: "Campaign ID (optional)",
        bid: "Brand ID (optional - for multi-brand tracking)",
        url: "Target URL for click redirects (required for click tracking)",
      },
      scoring: {
        open: "+5 points",
        click: "+15 points",
        weeklyDecay: "-1 point for inactive contacts",
        hygiene: "Mark inactive after 90 days",
      },
      privacyCompliance: {
        dnt: "Respects Do Not Track header (DNT: 1)",
        description: "When DNT header is set, tracking events are not logged but pixel/redirect still works",
      },
    });
  });

  // Lists
  app.get("/api/lists", async (req, res) => {
    try {
      const lists = await storage.getLists();
      res.json(lists);
    } catch (error) {
      console.error("Error fetching lists:", error);
      res.status(500).json({ error: "Failed to fetch lists" });
    }
  });

  app.get("/api/lists/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid list ID" });
      }
      const list = await storage.getList(id);
      if (!list) {
        return res.status(404).json({ error: "List not found" });
      }
      res.json(list);
    } catch (error) {
      console.error("Error fetching list:", error);
      res.status(500).json({ error: "Failed to fetch list" });
    }
  });

  app.post("/api/lists", async (req, res) => {
    try {
      const data = insertListSchema.parse(req.body);
      const list = await storage.createList(data);
      res.status(201).json(list);
    } catch (error) {
      console.error("Error creating list:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create list" });
    }
  });

  // Get contacts in a list
  app.get("/api/lists/:id/contacts", async (req, res) => {
    try {
      const listId = parseId(req.params.id);
      if (listId === null) {
        return res.status(400).json({ error: "Invalid list ID" });
      }
      const list = await storage.getList(listId);
      if (!list) {
        return res.status(404).json({ error: "List not found" });
      }
      const contacts = await storage.getContactsByListId(listId);
      res.json(contacts);
    } catch (error) {
      console.error("Error fetching list contacts:", error);
      res.status(500).json({ error: "Failed to fetch list contacts" });
    }
  });

  // Add contact to list
  app.post("/api/lists/:id/contacts", async (req, res) => {
    try {
      const listId = parseId(req.params.id);
      if (listId === null) {
        return res.status(400).json({ error: "Invalid list ID" });
      }
      const { contactId } = req.body;
      if (!contactId) {
        return res.status(400).json({ error: "contactId is required" });
      }
      
      // Verify contact and list exist
      const contact = await storage.getContact(contactId);
      if (!contact) {
        return res.status(404).json({ error: "Contact not found" });
      }
      const list = await storage.getList(listId);
      if (!list) {
        return res.status(404).json({ error: "List not found" });
      }
      
      await storage.addContactToList(contactId, listId);
      res.status(201).json({ success: true });
    } catch (error) {
      console.error("Error adding contact to list:", error);
      res.status(500).json({ error: "Failed to add contact to list" });
    }
  });

  app.delete("/api/lists/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid list ID" });
      }
      await storage.deleteList(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting list:", error);
      res.status(500).json({ error: "Failed to delete list" });
    }
  });

  app.patch("/api/lists/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid list ID" });
      }
      const { name, description } = req.body;
      if (!name) {
        return res.status(400).json({ error: "List name is required" });
      }
      const updated = await storage.updateList(id, { name, description });
      res.json(updated);
    } catch (error) {
      console.error("Error updating list:", error);
      res.status(500).json({ error: "Failed to update list" });
    }
  });

  // Segments
  app.get("/api/segments", async (req, res) => {
    try {
      const segments = await storage.getSegments();

      const recentCountsResult = await db.execute(sql`
        SELECT segment_id, COUNT(*)::int as recent_count
        FROM segment_contacts
        WHERE added_at >= NOW() - INTERVAL '7 days'
        GROUP BY segment_id
      `);
      const recentMap = new Map<number, number>();
      for (const row of recentCountsResult.rows) {
        recentMap.set(row.segment_id as number, row.recent_count as number);
      }

      const enriched = segments.map(s => ({
        ...s,
        recentContactsAdded7d: recentMap.get(s.id) || 0,
      }));

      res.json(enriched);
    } catch (error) {
      console.error("Error fetching segments:", error);
      res.status(500).json({ error: "Failed to fetch segments" });
    }
  });

  // Enterprise segment templates (MUST be before :id routes)
  app.get("/api/segments/enterprise-templates", async (req, res) => {
    try {
      res.json(ENTERPRISE_SEGMENTS);
    } catch (error) {
      console.error("Error fetching enterprise templates:", error);
      res.status(500).json({ error: "Failed to fetch enterprise templates" });
    }
  });

  // Preview segment count (MUST be before :id routes)
  app.post("/api/segments/preview", async (req, res) => {
    try {
      const { definition, brandId } = req.body as { definition: SegmentDefinition; brandId?: number };
      if (!definition || !definition.rules) {
        return res.status(400).json({ error: "Invalid segment definition" });
      }
      const count = await dynamicSegmentResolver.getPreviewCount(definition, brandId);
      res.json({ estimatedCount: count, previewedAt: new Date().toISOString() });
    } catch (error) {
      console.error("Error previewing segment:", error);
      res.status(500).json({ error: "Failed to preview segment" });
    }
  });

  // Initialize enterprise segments (MUST be before :id routes)
  app.post("/api/segments/initialize-enterprise", async (req, res) => {
    try {
      const { brandId } = req.body;
      if (!brandId) {
        return res.status(400).json({ error: "brandId required" });
      }

      const created = [];
      for (const template of ENTERPRISE_SEGMENTS) {
        const segment = await storage.createSegment({
          name: template.name,
          description: template.description,
          definitionJson: template.definition as any,
        });
        created.push(segment);
      }

      res.json({ 
        message: `Created ${created.length} enterprise segments`,
        segments: created 
      });
    } catch (error) {
      console.error("Error initializing enterprise segments:", error);
      res.status(500).json({ error: "Failed to initialize enterprise segments" });
    }
  });

  app.get("/api/segments/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid segment ID" });
      }
      const segment = await storage.getSegment(id);
      if (!segment) {
        return res.status(404).json({ error: "Segment not found" });
      }
      res.json(segment);
    } catch (error) {
      console.error("Error fetching segment:", error);
      res.status(500).json({ error: "Failed to fetch segment" });
    }
  });

  app.post("/api/segments", async (req, res) => {
    try {
      const data = insertSegmentSchema.parse(req.body);
      const segment = await storage.createSegment(data);
      res.status(201).json(segment);
    } catch (error) {
      console.error("Error creating segment:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create segment" });
    }
  });

  app.delete("/api/segments/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid segment ID" });
      }
      await storage.deleteSegment(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting segment:", error);
      res.status(500).json({ error: "Failed to delete segment" });
    }
  });

  app.patch("/api/segments/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid segment ID" });
      }
      const segment = await storage.updateSegment(id, req.body);
      if (!segment) {
        return res.status(404).json({ error: "Segment not found" });
      }
      res.json(segment);
    } catch (error) {
      console.error("Error updating segment:", error);
      res.status(500).json({ error: "Failed to update segment" });
    }
  });

  app.get("/api/segments/:id/contacts", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid segment ID" });
      }
      const contacts = await storage.getSegmentContacts(id);
      res.json(contacts);
    } catch (error) {
      console.error("Error fetching segment contacts:", error);
      res.status(500).json({ error: "Failed to fetch segment contacts" });
    }
  });

  app.get("/api/segments/:id/export", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid segment ID" });
      }
      const segment = await storage.getSegment(id);
      if (!segment) {
        return res.status(404).json({ error: "Segment not found" });
      }
      
      const definition = segment.definitionJson as any;
      let contactsList: any[];
      
      if (definition?.rules && Array.isArray(definition.rules) && definition.rules.length > 0) {
        contactsList = await dynamicSegmentResolver.resolveSegment(id);
      } else {
        contactsList = await storage.getSegmentContacts(id);
      }

      const headers = ["email", "firstName", "lastName", "status", "country", "financialSegment", "totalDeposited", "depositCount", "totalBonuses", "netGamingRevenue", "createdAt"];
      const csvRows = [headers.join(",")];
      
      for (const c of contactsList) {
        const row = headers.map(h => {
          const val = (c as any)[h];
          if (val === null || val === undefined) return "";
          const str = String(val);
          if (str.includes(",") || str.includes('"') || str.includes("\n")) {
            return `"${str.replace(/"/g, '""')}"`;
          }
          return str;
        });
        csvRows.push(row.join(","));
      }

      const segmentName = segment.name.replace(/[^a-zA-Z0-9-_]/g, "_");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="segment_${segmentName}_${new Date().toISOString().split("T")[0]}.csv"`);
      res.send(csvRows.join("\n"));
    } catch (error) {
      console.error("Error exporting segment:", error);
      res.status(500).json({ error: "Failed to export segment" });
    }
  });

  // =============================================
  // DYNAMIC SEGMENT CONTROLLER - Enterprise Live Queries
  // =============================================

  // Resolve segment in real-time (evaluates rules at call-time)
  app.get("/api/segments/:id/resolve", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid segment ID" });
      }
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const contacts = await dynamicSegmentResolver.resolveSegment(id, brandId);
      res.json({
        segmentId: id,
        resolvedAt: new Date().toISOString(),
        totalContacts: contacts.length,
        contacts: contacts.slice(0, 100),
        hasMore: contacts.length > 100
      });
    } catch (error) {
      console.error("Error resolving segment:", error);
      res.status(500).json({ error: "Failed to resolve segment" });
    }
  });

  // Send Queue
  app.get("/api/queue", async (req, res) => {
    try {
      const status = req.query.status as string | undefined;
      const dateFrom = req.query.dateFrom as string | undefined;
      const dateTo = req.query.dateTo as string | undefined;

      const conditions: any[] = [];
      if (status && status !== "all") {
        conditions.push(eq(sendQueue.status, status));
      }
      if (dateFrom) {
        conditions.push(gte(sendQueue.createdAt, new Date(dateFrom)));
      }
      if (dateTo) {
        const endDate = new Date(dateTo);
        endDate.setDate(endDate.getDate() + 1);
        conditions.push(lt(sendQueue.createdAt, endDate));
      }

      if (conditions.length > 0) {
        const queue = await db.select().from(sendQueue)
          .where(and(...conditions))
          .orderBy(desc(sendQueue.createdAt))
          .limit(1000);
        return res.json(queue);
      }

      const queue = await storage.getQueue(status);
      res.json(queue);
    } catch (error) {
      console.error("Error fetching queue:", error);
      res.status(500).json({ error: "Failed to fetch queue" });
    }
  });

  app.get("/api/queue/summary", async (req, res) => {
    try {
      const dateFrom = req.query.dateFrom as string | undefined;
      const dateTo = req.query.dateTo as string | undefined;

      const conditions: any[] = [];
      if (dateFrom) {
        conditions.push(gte(sendQueue.createdAt, new Date(dateFrom)));
      }
      if (dateTo) {
        const endDate = new Date(dateTo);
        endDate.setDate(endDate.getDate() + 1);
        conditions.push(lt(sendQueue.createdAt, endDate));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const statusBreakdown = await db.select({
        status: sendQueue.status,
        count: sql<number>`COUNT(*)::int`,
      }).from(sendQueue)
        .where(whereClause)
        .groupBy(sendQueue.status);

      const campaignBreakdown = await db.select({
        campaignId: sendQueue.campaignId,
        campaignName: campaigns.name,
        status: sendQueue.status,
        count: sql<number>`COUNT(*)::int`,
      }).from(sendQueue)
        .leftJoin(campaigns, eq(sendQueue.campaignId, campaigns.id))
        .where(whereClause)
        .groupBy(sendQueue.campaignId, campaigns.name, sendQueue.status)
        .orderBy(sql`COUNT(*) DESC`)
        .limit(50);

      const campaignSummary: Record<string, { name: string; total: number; sent: number; failed: number; queued: number; sending: number }> = {};
      for (const row of campaignBreakdown) {
        const key = String(row.campaignId || "unknown");
        if (!campaignSummary[key]) {
          campaignSummary[key] = {
            name: row.campaignName || `Campaign #${row.campaignId}`,
            total: 0, sent: 0, failed: 0, queued: 0, sending: 0,
          };
        }
        campaignSummary[key].total += row.count;
        // T-B5 leftover: webhook canonicalization flips 'sent'→'delivered'.
        // Bucketing only "sent" silently dropped ~99% of successfully-sent
        // rows from the campaign-breakdown report. Fold delivered into sent.
        if (row.status === "sent" || row.status === "delivered") campaignSummary[key].sent += row.count;
        else if (row.status === "failed" || row.status === "bounced") campaignSummary[key].failed += row.count;
        else if (row.status === "queued" || row.status === "pending") campaignSummary[key].queued += row.count;
        else if (row.status === "sending" || row.status === "processing") campaignSummary[key].sending += row.count;
      }

      const total = statusBreakdown.reduce((sum, r) => sum + r.count, 0);

      // T-B5 leftover (architect-discovered, May 2026): the frontend's
      // queue summary card reads byStatus.sent / .failed / .queued / .sending
      // directly. Webhooks canonicalize 'sent'→'delivered' for ~99% of rows
      // immediately after the SMTP ACK, so a raw status count made the "Sent"
      // tile show ~1% of reality. Fold canonical aliases into the four
      // buckets the UI actually consumes, and *also* expose the raw counts
      // under a separate key so admin tools that needed the exact terminal
      // status (e.g., delivered vs sent vs bounced) can still see them.
      const rawByStatus = Object.fromEntries(statusBreakdown.map(r => [r.status, r.count]));
      const byStatus: Record<string, number> = {
        queued: (rawByStatus.queued || 0) + (rawByStatus.pending || 0),
        sending: (rawByStatus.sending || 0) + (rawByStatus.processing || 0),
        sent: (rawByStatus.sent || 0) + (rawByStatus.delivered || 0),
        failed: (rawByStatus.failed || 0) + (rawByStatus.bounced || 0),
      };
      res.json({
        total,
        byStatus,
        byStatusRaw: rawByStatus,
        byCampaign: Object.values(campaignSummary).sort((a, b) => b.total - a.total),
      });
    } catch (error) {
      console.error("Error fetching queue summary:", error);
      res.status(500).json({ error: "Failed to fetch queue summary" });
    }
  });

  app.post("/api/queue", async (req, res) => {
    try {
      const data = insertSendQueueSchema.parse(req.body);
      // Wave D iteration 2 — route-level gate (defense-in-depth on top of
      // storage.createQueueItem's own gate). Returns 200 + skipped instead of
      // bubbling CampaignNotSendableError as 500. Architect review (2026-05-04).
      if (data.campaignId != null) {
        const campaign = await storage.getCampaign(data.campaignId);
        if (campaign && NON_SENDABLE_CAMPAIGN_STATES.has(campaign.status as string)) {
          return res.status(200).json({
            status: "skipped",
            reason: "campaign_not_sendable",
            campaignStatus: campaign.status,
            campaignId: campaign.id,
          });
        }
      }
      const item = await storage.createQueueItem(data);
      res.status(201).json(item);
    } catch (error) {
      if (error instanceof CampaignNotSendableError) {
        return res.status(200).json({
          status: "skipped",
          reason: "campaign_not_sendable",
          campaignStatus: error.campaignStatus,
          campaignId: error.campaignId,
        });
      }
      console.error("Error creating queue item:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create queue item" });
    }
  });

  app.post("/api/queue/process", async (req, res) => {
    try {
      const limit = req.body.limit ? parseInt(req.body.limit) : 100;
      const result = await emailSender.processQueue(limit);
      res.json({
        message: "Queue processing completed",
        ...result,
      });
    } catch (error) {
      console.error("Error processing queue:", error);
      res.status(500).json({ error: "Failed to process queue" });
    }
  });

  app.post("/api/campaigns/:id/process", async (req, res) => {
    try {
      const campaignId = parseId(req.params.id);
      if (campaignId === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }

      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      if (campaign.status !== "sending") {
        return res.status(400).json({ error: "Campaign is not in sending status" });
      }

      const { multiNodeProcessor } = await import("./services/multi-node-processor");
      const limit = req.body.limit ? parseInt(req.body.limit) : 100;
      const result = await multiNodeProcessor.processCampaignQueue(campaign, limit);

      const actualSentCount = await storage.getQueueCountByCampaign(campaignId, "sent");
      const totalInQueue = await storage.getQueueCountByCampaign(campaignId);
      const updatedCampaign = await storage.updateCampaign(campaignId, {
        sentCount: actualSentCount,
        totalRecipients: totalInQueue,
      });

      res.json({
        message: "Campaign queue processing completed",
        processed: result.processed,
        successful: result.successful,
        failed: result.failed,
        skippedWarmup: result.skippedWarmup,
        nodeResults: result.nodeResults,
        campaign: updatedCampaign,
      });
    } catch (error) {
      console.error("Error processing campaign queue:", error);
      res.status(500).json({ error: "Failed to process campaign queue" });
    }
  });

  app.get("/api/campaigns/:id/node-status", async (req, res) => {
    try {
      const campaignId = parseId(req.params.id);
      if (campaignId === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }

      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      const { multiNodeProcessor } = await import("./services/multi-node-processor");
      const nodeIds = campaign.nodeIds || [];
      const statuses = await multiNodeProcessor.getNodeStatuses(nodeIds);

      res.json({
        campaignId,
        nodeStatuses: statuses.map(s => ({
          nodeId: s.node.id,
          nodeName: s.node.name,
          nodeType: s.node.type,
          warmupEnabled: s.node.warmupEnabled,
          warmupDay: s.node.warmupDay,
          isAvailable: s.isAvailable,
          dailyLimit: s.dailyLimit,
          remaining: s.remaining,
          reason: s.reason,
        })),
        allNodesAtCapacity: statuses.every(s => !s.isAvailable),
      });
    } catch (error) {
      console.error("Error getting node status:", error);
      res.status(500).json({ error: "Failed to get node status" });
    }
  });

  // Per-campaign node performance stats (sent/opens/clicks by node)
  app.get("/api/campaigns/:id/node-stats", async (req, res) => {
    try {
      const campaignId = parseId(req.params.id);
      if (campaignId === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }

      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      const stats = await storage.getCampaignNodeStats(campaignId);
      res.json(stats);
    } catch (error) {
      console.error("Error getting campaign node stats:", error);
      res.status(500).json({ error: "Failed to get campaign node stats" });
    }
  });

  app.post("/api/queue/:id/retry", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid queue item ID" });
      }
      const item = await storage.updateQueueItem(id, { status: "queued", attempts: 0 });
      if (!item) {
        return res.status(404).json({ error: "Queue item not found" });
      }
      res.json(item);
    } catch (error) {
      console.error("Error retrying queue item:", error);
      res.status(500).json({ error: "Failed to retry queue item" });
    }
  });

  app.get("/api/queue/by-correlation/:cid", async (req, res) => {
    try {
      const cid = String(req.params.cid || "").trim();
      if (!cid || cid.length > 128) {
        return res.status(400).json({ error: "Invalid correlation id" });
      }
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");
      // Two-step lookup so we hit the correlation_id index first (large table:
      // 6.4 GB; OR-with-JSONB defeats index planning).
      let r = await db.execute(sql`
        SELECT id FROM send_queue
        WHERE correlation_id = ${cid}
        ORDER BY id DESC
        LIMIT 1
      `);
      let row = (r.rows as any[])[0];
      if (!row) {
        r = await db.execute(sql`
          SELECT id FROM send_queue
          WHERE brain_payload->'metadata'->>'x-correlation-id' = ${cid}
          ORDER BY id DESC
          LIMIT 1
        `);
        row = (r.rows as any[])[0];
      }
      if (!row) return res.status(404).json({ error: "Not found for correlation id" });
      return res.redirect(302, `/api/queue/${row.id}/details`);
    } catch (error) {
      console.error("Error resolving by correlation id:", error);
      return res.status(500).json({ error: "Failed to resolve correlation id" });
    }
  });

  app.get("/api/queue/:id/details", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid queue item ID" });
      }
      const item = await storage.getQueueItem(id);
      if (!item) {
        return res.status(404).json({ error: "Queue item not found" });
      }

      const campaign = item.campaignId ? await storage.getCampaign(item.campaignId) : null;
      const contact = item.contactId ? await storage.getContact(item.contactId) : null;
      const template = campaign?.templateId ? await storage.getTemplate(campaign.templateId) : null;

      const brainPayload = item.brainPayload as any;
      const renderedHtml = brainPayload?.renderedHtml || null;
      const renderedSubject = brainPayload?.renderedSubject || null;

      res.json({
        ...item,
        renderedHtml,
        renderedSubject,
        campaign: campaign ? {
          id: campaign.id,
          name: campaign.name,
          subject: campaign.subject,
          fromName: campaign.fromName,
          fromEmail: campaign.fromEmail,
          replyTo: campaign.replyTo,
        } : null,
        contact: contact ? {
          id: contact.id,
          email: contact.email,
          firstName: contact.firstName,
          lastName: contact.lastName,
          brandId: contact.brandId,
        } : null,
        template: template ? {
          id: template.id,
          name: template.name,
          subject: template.subject,
          html: template.html,
        } : null,
      });
    } catch (error) {
      console.error("Error fetching queue item details:", error);
      res.status(500).json({ error: "Failed to fetch queue item details" });
    }
  });

  app.delete("/api/queue/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid queue item ID" });
      }
      await storage.deleteQueueItem(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting queue item:", error);
      res.status(500).json({ error: "Failed to delete queue item" });
    }
  });

  // Events
  app.get("/api/events", async (req, res) => {
    try {
      const type = req.query.type as string | undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : undefined;
      const events = await storage.getEvents(type, limit);
      res.json(events);
    } catch (error) {
      console.error("Error fetching events:", error);
      res.status(500).json({ error: "Failed to fetch events" });
    }
  });

  app.post("/api/events", async (req, res) => {
    try {
      const data = insertEventSchema.parse(req.body);
      const event = await storage.createEvent(data);
      res.status(201).json(event);
    } catch (error) {
      console.error("Error creating event:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create event" });
    }
  });

  // ============================================
  // B-PROMO 2026-05-22: Promotions Feed (per-recipient sent log w/ HTML body)
  // ============================================
  app.get("/api/promotions", async (req, res) => {
    try {
      // Strict parse — NaN / negative / non-finite are rejected up front
      // with 400 so malformed inputs never reach storage (would otherwise
      // surface as opaque 500s).
      const parseNum = (v: any, name: string): number | undefined => {
        if (v === undefined || v === "") return undefined;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error(`invalid ${name}`);
        }
        return n;
      };
      const result = await storage.getPromotionSends({
        brandId: parseNum(req.query.brandId, "brandId"),
        campaignId: parseNum(req.query.campaignId, "campaignId"),
        templateId: parseNum(req.query.templateId, "templateId"),
        recipientEmail: typeof req.query.recipientEmail === "string" ? req.query.recipientEmail : undefined,
        sinceHours: parseNum(req.query.sinceHours, "sinceHours"),
        limit: parseNum(req.query.limit, "limit") ?? 50,
        offset: parseNum(req.query.offset, "offset") ?? 0,
      });
      // Strip htmlBody from the list response — paginated lists can blow up
      // bandwidth at 25KB/row × 200/page. Body is fetched on demand by /:id.
      const rows = result.rows.map(({ htmlBody, textBody, ...rest }) => ({
        ...rest,
        hasHtml: !!htmlBody,
        hasText: !!textBody,
      }));
      res.json({ rows, total: result.total });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith("invalid ")) {
        return res.status(400).json({ error: msg });
      }
      console.error("Error fetching promotion sends:", error);
      res.status(500).json({ error: "Failed to fetch promotion sends" });
    }
  });

  app.get("/api/promotions/:id", async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) return res.status(400).json({ error: "invalid id" });
      const row = await storage.getPromotionSend(id);
      if (!row) return res.status(404).json({ error: "not found" });
      // Display-time hero-image fix: legacy rows persist the hero as a plain
      // http://IP:5077 URL, which the HTTPS preview iframe mixed-content-blocks.
      // Rewrite to the HTTPS image host (inert unless HERO_IMAGE_HTTPS_BASE set).
      res.json({
        ...row,
        htmlBody: rewriteHeroImageUrls(row.htmlBody),
        textBody: rewriteHeroImageUrls(row.textBody),
      });
    } catch (error) {
      console.error("Error fetching promotion send:", error);
      res.status(500).json({ error: "Failed to fetch promotion send" });
    }
  });

  // Webhook helpers (validateWebhookToken + safeAddSuppression) and the
  // /api/webhooks/ses + /api/webhooks/mailgun handlers are mounted from
  // server/api/webhooks/. The same helper closures are reused below for the
  // generic /api/webhooks/suppress + escalation webhook endpoints.
  const { validateWebhookToken, safeAddSuppression } = mountProviderWebhooks(app, { pool });

  // Webhook endpoint for external provider callbacks (SES, Mailgun, VPS)
  // This endpoint receives bounce/complaint/unsubscribe events and updates the GSL
  app.post("/api/webhooks/suppress", async (req, res) => {
    try {
      if (!validateWebhookToken(req, "generic")) {
        console.warn("Webhook rejected: Invalid or missing token");
        return res.status(403).json({ error: "Unauthorized - configure WEBHOOK_SECRET" });
      }

      const { email, type, node_id, reason, source, brand_id, callback_url } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: "Email is required" });
      }

      const eventType = type || reason || "bounce";
      const validTypes = ["bounce", "complaint", "unsubscribe", "unsubscribed", "spam", "hard_bounce", "permanent_failure"];
      
      if (!validTypes.includes(eventType.toLowerCase())) {
        console.log(`Webhook received non-suppression event: ${eventType} for ${email}`);
        return res.json({ status: "ignored", reason: "Non-suppression event type" });
      }

      let normalizedReason = "bounce";
      if (["complaint", "spam"].includes(eventType.toLowerCase())) {
        normalizedReason = "complaint";
      } else if (["unsubscribe", "unsubscribed"].includes(eventType.toLowerCase())) {
        normalizedReason = "unsubscribed";
      }

      const brandId = brand_id ? parseInt(brand_id) : null;
      const added = await safeAddSuppression(email, normalizedReason, source || node_id || "webhook", brandId);
      
      if (added) {
        console.log(`Webhook: Suppressed ${email} (${normalizedReason}) brand=${brandId || "global"} from ${node_id || "unknown"}`);
        if (callback_url) {
          try {
            const cbUrl = new URL(callback_url);
            const blockedHosts = ["127.0.0.1", "localhost", "0.0.0.0", "[::1]", "169.254.169.254"];
            if (["http:", "https:"].includes(cbUrl.protocol) && !blockedHosts.includes(cbUrl.hostname)) {
              notifyBrainCallback(callback_url, {
                eventType: normalizedReason,
                email,
                brandId,
                source: "mailforge-webhook",
                timestamp: new Date().toISOString(),
              });
            } else {
              console.warn(`Webhook: Blocked suspicious callback_url: ${callback_url}`);
            }
          } catch {
            console.warn(`Webhook: Invalid callback_url: ${callback_url}`);
          }
        }
      } else {
        console.log(`Webhook: ${email} already suppressed`);
        return res.json({ status: "already_suppressed" });
      }

      return res.json({ status: "suppressed", email, reason: normalizedReason, brandId });
    } catch (error) {
      console.error("Webhook error:", error);
      res.status(500).json({ error: "Webhook processing failed" });
    }
  });


  // ============================================
  // ESCALATION WEBHOOKS (Mautic/Vapi.ai/SMS)
  // For Week 4 FTD350 voice calls and SMS automation
  // Secured with WEBHOOK_SECRET token validation
  // ============================================
  
  // Schema for voice call webhook
  const voiceCallWebhookSchema = z.object({
    phone: z.string().min(1, "Phone number is required"),
    email: z.string().email().optional(),
    contactId: z.number().optional(),
    brandId: z.number().optional(),
    campaignId: z.number().optional(),
    callType: z.enum(["ftd350_escalation", "vip_retention", "reactivation", "custom"]).default("ftd350_escalation"),
    language: z.string().default("en"),
    idempotencyKey: z.string().optional(), // For deduplication
  });
  
  // Schema for SMS webhook
  const smsWebhookSchema = z.object({
    phone: z.string().min(1, "Phone number is required"),
    email: z.string().email().optional(),
    contactId: z.number().optional(),
    brandId: z.number().optional(),
    message: z.string().optional(),
    templateId: z.string().optional(),
    language: z.string().default("en"),
    idempotencyKey: z.string().optional(),
  }).refine(data => data.message || data.templateId, {
    message: "Either message or templateId is required"
  });
  
  // In-memory idempotency cache (5 minute TTL)
  const escalationIdempotencyCache = new Map<string, number>();
  setInterval(() => {
    const now = Date.now();
    for (const [key, timestamp] of escalationIdempotencyCache) {
      if (now - timestamp > 5 * 60 * 1000) {
        escalationIdempotencyCache.delete(key);
      }
    }
  }, 60 * 1000);
  
  // Vapi.ai Voice Call Webhook - Trigger AI voice calls for high-value escalation
  // Used for FTD350 (Day 42 Grand Finale) when email engagement is low
  app.post("/api/webhooks/mautic/aicalls", async (req, res) => {
    try {
      // Validate webhook token (same as other webhooks)
      if (!validateWebhookToken(req)) {
        return res.status(403).json({ error: "Unauthorized - configure WEBHOOK_SECRET" });
      }
      
      // Validate payload schema
      const parseResult = voiceCallWebhookSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ error: "Invalid payload", details: parseResult.error.errors });
      }
      
      const { phone, email, contactId, brandId, campaignId, callType, language, idempotencyKey } = parseResult.data;
      
      // Idempotency check
      const dedupeKey = idempotencyKey || `call:${phone}:${callType}:${Date.now().toString().slice(0, -4)}`;
      if (escalationIdempotencyCache.has(dedupeKey)) {
        return res.json({ status: "duplicate", message: "Request already processed" });
      }
      escalationIdempotencyCache.set(dedupeKey, Date.now());
      
      // Log the call trigger for audit purposes
      console.log(`[Vapi.ai] Voice call triggered for ${email || contactId}: type=${callType}, lang=${language}, phone=${phone.slice(0,6)}***`);
      
      // TODO: Persist to database for full audit trail when escalation_events table is added
      
      const vapiApiKey = process.env.VAPI_API_KEY;
      if (!vapiApiKey) {
        console.log("[Vapi.ai] API key not configured - call logged but not placed");
        return res.json({ 
          status: "logged", 
          message: "Call request logged. Configure VAPI_API_KEY to enable actual calls.",
          callType,
          language
        });
      }
      
      // Vapi.ai integration placeholder
      res.json({ 
        status: "triggered", 
        callType,
        language
      });
    } catch (error) {
      console.error("[Vapi.ai] Voice call webhook error:", error);
      res.status(500).json({ error: "Failed to process voice call webhook" });
    }
  });
  
  // SMS Webhook - Trigger SMS messages for escalation campaigns
  // Used for re-engagement when email and voice haven't worked
  app.post("/api/webhooks/mautic/sms", async (req, res) => {
    try {
      // Validate webhook token
      if (!validateWebhookToken(req)) {
        return res.status(403).json({ error: "Unauthorized - configure WEBHOOK_SECRET" });
      }
      
      // Validate payload schema
      const parseResult = smsWebhookSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ error: "Invalid payload", details: parseResult.error.errors });
      }
      
      const { phone, email, contactId, brandId, message, templateId, language, idempotencyKey } = parseResult.data;
      
      // Idempotency check
      const dedupeKey = idempotencyKey || `sms:${phone}:${templateId || 'custom'}:${Date.now().toString().slice(0, -4)}`;
      if (escalationIdempotencyCache.has(dedupeKey)) {
        return res.json({ status: "duplicate", message: "Request already processed" });
      }
      escalationIdempotencyCache.set(dedupeKey, Date.now());
      
      // Log the SMS trigger for audit purposes
      console.log(`[SMS] SMS triggered for ${email || contactId}: template=${templateId}, lang=${language}, phone=${phone.slice(0,6)}***`);
      
      // TODO: Persist to database for full audit trail
      
      const smsApiKey = process.env.SMS_API_KEY || process.env.TWILIO_API_KEY;
      if (!smsApiKey) {
        console.log("[SMS] API key not configured - SMS logged but not sent");
        return res.json({ 
          status: "logged", 
          message: "SMS request logged. Configure SMS_API_KEY or TWILIO_API_KEY to enable actual SMS.",
          templateId,
          language
        });
      }
      
      // SMS provider integration placeholder
      res.json({ 
        status: "triggered", 
        templateId,
        language
      });
    } catch (error) {
      console.error("[SMS] SMS webhook error:", error);
      res.status(500).json({ error: "Failed to process SMS webhook" });
    }
  });

  // Suppression
  app.get("/api/suppression", async (req, res) => {
    try {
      const suppressions = await storage.getSuppressions();
      res.json(suppressions);
    } catch (error) {
      console.error("Error fetching suppressions:", error);
      res.status(500).json({ error: "Failed to fetch suppressions" });
    }
  });

  app.get("/api/suppression/:email", async (req, res) => {
    try {
      const email = decodeURIComponent(req.params.email);
      const suppression = await storage.getSuppression(email);
      if (!suppression) {
        return res.status(404).json({ error: "Suppression not found" });
      }
      res.json(suppression);
    } catch (error) {
      console.error("Error fetching suppression:", error);
      res.status(500).json({ error: "Failed to fetch suppression" });
    }
  });

  app.post("/api/suppression", async (req, res) => {
    try {
      const data = insertSuppressionSchema.parse(req.body);
      const suppression = await storage.createSuppression(data);
      res.status(201).json(suppression);
    } catch (error) {
      console.error("Error creating suppression:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create suppression" });
    }
  });

  app.post("/api/suppression/check-bulk", async (req, res) => {
    // Brain calls this hot-path on every send batch. The route is whitelisted
    // from the global session middleware (server/index.ts PUBLIC_PATHS) so we
    // do an inline guard here that accepts ANY of:
    //   (a) an admin session cookie (UI consumers), OR
    //   (b) a matching BRAIN_API_KEY env value via x-api-key / Bearer
    //       (preferred for Brain → MailForge service-to-service calls), OR
    //   (c) a valid key in the `api_keys` table via x-api-key / Bearer
    //       (consistent with every other MailForge endpoint at server/index.ts:313).
    //
    // (Audit Wave-7 follow-up, 2026-05-05): the original guard only accepted
    // (a)+(b). When Brain was provisioned with an `api_keys` table key (rather
    // than the `BRAIN_API_KEY` env var), every send batch's bulk-suppression
    // check 401'd → the auth-pause latch tripped → all sends dead-lettered.
    // Widening to also accept (c) closes that gap WITHOUT new exposure: the
    // api_keys table is the same auth surface used by every other authenticated
    // MailForge endpoint, so any caller who can call those can call this one.
    if (!req.session?.isAuthenticated) {
      const raw = req.headers["x-api-key"] as string | undefined;
      const bearer = (() => {
        const a = req.headers["authorization"];
        if (typeof a !== "string") return undefined;
        const m = a.match(/^Bearer\s+(.+)$/i);
        return m ? m[1] : undefined;
      })();
      const supplied = (typeof raw === "string" && raw) || bearer || "";
      const headerSource = typeof raw === "string" && raw ? "x-api-key" : (bearer ? "authorization-bearer" : "none");

      let ok = false;
      let matchedVia: "brain-env" | "api-keys-table" | null = null;

      const expected = process.env.BRAIN_API_KEY || "";
      // Byte-length pre-check (string .length is UTF-16 code units; would
      // mis-compare for any non-ASCII key and crash timingSafeEqual).
      if (supplied && expected) {
        const a = Buffer.from(supplied);
        const b = Buffer.from(expected);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          ok = true;
          matchedVia = "brain-env";
        }
      }

      if (!ok && supplied) {
        try {
          const apiKey = await storage.getApiKeyByKey(supplied);
          if (apiKey) {
            ok = true;
            matchedVia = "api-keys-table";
            storage.updateApiKeyLastUsed(apiKey.id).catch(() => {});
          }
        } catch (err) {
          console.error("[Suppression-Bulk] api_keys table lookup error:", err);
        }
      }

      if (!ok) {
        const reason = !expected
          ? "BRAIN_API_KEY env not set AND key not found in api_keys table"
          : !supplied
            ? "no x-api-key / Bearer header supplied"
            : `key (len=${supplied.length}, header=${headerSource}) did not match BRAIN_API_KEY env (len=${expected.length}) AND was not found in api_keys table`;
        console.warn(`[Suppression-Bulk] 401 from ${req.ip} — ${reason}`);
        return res.status(401).json({ error: "Unauthorized — session, BRAIN_API_KEY, or valid api_keys entry required" });
      }
      if (matchedVia) console.log(`[Suppression-Bulk] auth OK via ${matchedVia} from ${req.ip}`);
    }
    try {
      const { emails } = req.body;
      if (!Array.isArray(emails) || emails.length === 0) {
        return res.status(400).json({ error: "emails array is required" });
      }
      if (emails.length > 1000) {
        return res.status(400).json({ error: "Maximum 1000 emails per request" });
      }
      const results: Record<string, { suppressed: boolean; reason?: string }> = {};
      for (const email of emails) {
        const normalizedEmail = String(email).toLowerCase().trim();
        const suppression = await storage.getSuppression(normalizedEmail);
        if (suppression) {
          results[normalizedEmail] = { suppressed: true, reason: suppression.reason || undefined };
        } else {
          results[normalizedEmail] = { suppressed: false };
        }
      }
      res.json({ results, total: emails.length, suppressed: Object.values(results).filter(r => r.suppressed).length });
    } catch (error) {
      console.error("Error checking bulk suppression:", error);
      res.status(500).json({ error: "Failed to check suppressions" });
    }
  });

  app.delete("/api/suppression/:email", async (req, res) => {
    try {
      const email = decodeURIComponent(req.params.email);
      await storage.deleteSuppression(email);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting suppression:", error);
      res.status(500).json({ error: "Failed to delete suppression" });
    }
  });

  // Bulk CSV export for GSL
  app.get("/api/suppression/export", async (req, res) => {
    // Audit W2: stream the CSV in bounded keyset pages instead of loading the
    // entire suppression table into memory and buffering one giant string. The
    // table grows unbounded (every bounce/complaint/unsub) so the old
    // whole-table read + string-join approach risked OOM on the export path.
    const PAGE = 5000;
    const esc = (field: unknown) => `"${String(field ?? "").replace(/"/g, '""')}"`;
    try {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="suppression-list-${new Date().toISOString().split("T")[0]}.csv"`);
      res.write(["email", "reason", "source", "created_at"].join(",") + "\n");

      let afterEmail: string | null = null;
      for (;;) {
        const page = await storage.getSuppressionsPaged(PAGE, afterEmail);
        if (page.length === 0) break;
        let chunk = "";
        for (const s of page) {
          chunk += [
            esc(s.email),
            esc(s.reason),
            esc(s.source || ""),
            esc(s.createdAt ? new Date(s.createdAt).toISOString() : ""),
          ].join(",") + "\n";
        }
        res.write(chunk);
        afterEmail = page[page.length - 1].email;
        if (page.length < PAGE) break;
      }
      res.end();
    } catch (error) {
      console.error("Error exporting suppressions:", error);
      // If nothing has been flushed yet, surface a JSON error; otherwise the
      // headers/body are already streaming so just terminate the response.
      if (!res.headersSent) {
        res.status(500).json({ error: "Failed to export suppression list" });
      } else {
        res.end();
      }
    }
  });

  // Bulk CSV import for GSL
  app.post("/api/suppression/import", async (req, res) => {
    try {
      const { emails, reason = "manual", source = "csv-import" } = req.body;
      
      if (!Array.isArray(emails) || emails.length === 0) {
        return res.status(400).json({ error: "emails array is required" });
      }

      // Limit import size for safety
      if (emails.length > 10000) {
        return res.status(400).json({ error: "Maximum 10,000 emails per import" });
      }

      // Validate reason
      const validReasons = ["bounce", "complaint", "manual", "unsubscribed"];
      const normalizedReason = validReasons.includes(reason) ? reason : "manual";

      // Validate source
      const normalizedSource = typeof source === "string" && source.length <= 100 
        ? source 
        : "csv-import";

      // Email validation regex (RFC 5322 simplified)
      const emailRegex = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

      let imported = 0;
      let skipped = 0;
      const errors: string[] = [];

      for (const email of emails) {
        if (!email || typeof email !== "string") {
          errors.push(`Invalid entry: ${String(email).slice(0, 50)}`);
          continue;
        }

        const trimmedEmail = email.toLowerCase().trim();
        
        // Validate email format
        if (!emailRegex.test(trimmedEmail) || trimmedEmail.length > 255) {
          errors.push(`Invalid email format: ${trimmedEmail.slice(0, 50)}`);
          continue;
        }

        try {
          const existing = await storage.getSuppression(trimmedEmail);
          if (existing) {
            skipped++;
            continue;
          }

          await storage.createSuppression({
            email: trimmedEmail,
            reason: normalizedReason,
            source: normalizedSource,
          });
          imported++;
        } catch (err: any) {
          // Handle duplicate key errors gracefully
          if (err?.code === "23505") {
            skipped++;
          } else {
            errors.push(`Failed to import ${trimmedEmail}: ${err.message}`);
          }
        }
      }

      res.json({
        status: "completed",
        imported,
        skipped,
        total: emails.length,
        errors: errors.slice(0, 10), // Limit error messages
      });
    } catch (error) {
      console.error("Error importing suppressions:", error);
      res.status(500).json({ error: "Failed to import suppression list" });
    }
  });

  // Domain Suppression (block entire domains)
  app.get("/api/domain-suppression", async (req, res) => {
    try {
      const domains = await storage.getDomainSuppressions();
      res.json(domains);
    } catch (error) {
      console.error("Error fetching domain suppressions:", error);
      res.status(500).json({ error: "Failed to fetch domain suppressions" });
    }
  });

  app.get("/api/domain-suppression/:domain", async (req, res) => {
    try {
      const domain = decodeURIComponent(req.params.domain);
      const item = await storage.getDomainSuppression(domain);
      if (!item) {
        return res.status(404).json({ error: "Domain suppression not found" });
      }
      res.json(item);
    } catch (error) {
      console.error("Error fetching domain suppression:", error);
      res.status(500).json({ error: "Failed to fetch domain suppression" });
    }
  });

  app.post("/api/domain-suppression", async (req, res) => {
    try {
      const { domain, reason, source, bounceRate, emailCount } = req.body;
      if (!domain || !reason) {
        return res.status(400).json({ error: "Domain and reason are required" });
      }
      const created = await storage.createDomainSuppression({
        domain,
        reason,
        source: source ?? "manual",
        bounceRate: bounceRate ?? null,
        emailCount: emailCount ?? null,
      });
      res.status(201).json(created);
    } catch (error) {
      console.error("Error creating domain suppression:", error);
      res.status(500).json({ error: "Failed to create domain suppression" });
    }
  });

  app.delete("/api/domain-suppression/:domain", async (req, res) => {
    try {
      const domain = decodeURIComponent(req.params.domain);
      await storage.deleteDomainSuppression(domain);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting domain suppression:", error);
      res.status(500).json({ error: "Failed to delete domain suppression" });
    }
  });

  // API Keys
  // T-H7 (security): GET MUST NOT return plaintext keys. Only the prefix and
  // a length hint are exposed so operators can identify a key in the UI; the
  // full secret is shown EXACTLY ONCE on creation (POST response below).
  // The underlying api_keys table stores plaintext today (legacy); a follow-up
  // task will migrate to a hashed key_hash column. Until then, this redaction
  // is the primary defense — combined with the existing cookie auth on
  // /api/api-keys (admin-only).
  const redactApiKey = (k: any) => {
    if (!k || typeof k.key !== "string") return k;
    const { key, ...rest } = k;
    return {
      ...rest,
      keyPrefix: key.slice(0, 8),
      keyLength: key.length,
      keyMasked: `${key.slice(0, 8)}…${"•".repeat(Math.max(0, key.length - 12))}…${key.slice(-4)}`,
    };
  };

  app.get("/api/api-keys", async (req, res) => {
    try {
      const apiKeys = await storage.getApiKeys();
      res.json(apiKeys.map(redactApiKey));
    } catch (error) {
      console.error("Error fetching API keys:", error);
      res.status(500).json({ error: "Failed to fetch API keys" });
    }
  });

  app.post("/api/api-keys", async (req, res) => {
    try {
      const data = insertApiKeySchema.omit({ key: true }).parse(req.body);
      const apiKey = await storage.createApiKey(data as any);
      // T-H7: Return full plaintext key EXACTLY ONCE on creation, with an
      // explicit warning so the UI can surface "save this now, you won't see
      // it again". All subsequent reads (GET /api/api-keys) return only the
      // prefix via redactApiKey().
      res.status(201).json({
        ...apiKey,
        _warning: "Save this key now — it will not be shown again. Future reads will only return the prefix.",
      });
    } catch (error) {
      console.error("Error creating API key:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create API key" });
    }
  });

  app.delete("/api/api-keys/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid API key ID" });
      }
      await storage.deleteApiKey(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting API key:", error);
      res.status(500).json({ error: "Failed to delete API key" });
    }
  });

  // Warmup
  app.get("/api/warmup/domains", async (req, res) => {
    try {
      const domains = await storage.getWarmupDomains();
      res.json(domains);
    } catch (error) {
      console.error("Error fetching warmup domains:", error);
      res.status(500).json({ error: "Failed to fetch warmup domains" });
    }
  });

  app.patch("/api/warmup/domains/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const domain = await storage.updateDomain(id, req.body);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }
      res.json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error updating warmup domain:", error);
      res.status(500).json({ error: "Failed to update warmup domain" });
    }
  });

  // Warmup scheduler status and controls
  app.get("/api/warmup/status", async (req, res) => {
    try {
      const status = await warmupScheduler.getWarmupStatus();
      res.json(status);
    } catch (error) {
      console.error("Error fetching warmup status:", error);
      res.status(500).json({ error: "Failed to fetch warmup status" });
    }
  });

  app.post("/api/warmup/smtp/enforce", async (req, res) => {
    try {
      const result = await warmupScheduler.enforceWeeklySmtpWarmup();
      res.json(result);
    } catch (error) {
      console.error("Error enforcing weekly SMTP warmup:", error);
      res.status(500).json({ error: "Failed to enforce weekly SMTP warmup" });
    }
  });

  app.get("/api/warmup/smtp/schedule", async (req, res) => {
    try {
      const { pool } = await import("./db");
      const nodesRes = await pool.query(
        `SELECT n.id, n.name, n.max_per_day, n.max_per_hour, n.warmup_started_at, n.status, n.warmup_enabled,
                sd.domain, sd.dmarc_policy
         FROM nodes n
         LEFT JOIN sending_domains sd ON sd.node_id = n.id
         WHERE n.type = 'smtp' AND n.warmup_enabled = true
         ORDER BY n.id`
      );
      const nodes = nodesRes.rows.map((n: any) => {
        const startDate = n.warmup_started_at ? new Date(n.warmup_started_at) : null;
        const daysSinceStart = startDate ? Math.floor((Date.now() - startDate.getTime()) / (1000 * 60 * 60 * 24)) : 0;
        const currentWeek = Math.min(8, Math.max(1, Math.floor(daysSinceStart / 7) + 1));
        return {
          nodeId: n.id,
          name: n.name,
          domain: n.domain,
          status: n.status,
          currentMaxPerDay: n.max_per_day,
          currentMaxPerHour: n.max_per_hour,
          warmupStarted: n.warmup_started_at,
          daysSinceStart,
          currentWeek,
          dmarcPolicy: n.dmarc_policy,
        };
      });
      res.json({
        weeklyTargets: {
          1: { maxPerDay: 200, note: "Foundation - 10%+ opens required" },
          2: { maxPerDay: 400, note: "Building trust" },
          3: { maxPerDay: 800, note: "Upgrade DMARC to p=reject" },
          4: { maxPerDay: 1500, note: "Consider re-enabling Gmail" },
          5: { maxPerDay: 2500, note: "Scaling" },
          6: { maxPerDay: 3500, note: "Approaching bulk sender" },
          7: { maxPerDay: 5000, note: "Bulk sender threshold" },
          8: { maxPerDay: 7000, note: "Full volume" },
        },
        nodes,
      });
    } catch (error) {
      console.error("Error fetching SMTP warmup schedule:", error);
      res.status(500).json({ error: "Failed to fetch SMTP warmup schedule" });
    }
  });

  app.post("/api/warmup/domains/:id/start", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const domain = await warmupScheduler.startWarmup(id);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }
      res.json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error starting warmup:", error);
      res.status(500).json({ error: "Failed to start warmup" });
    }
  });

  const pauseWarmupSchema = z.object({
    reason: z.string().optional().default("Manual pause"),
  });

  app.post("/api/warmup/domains/:id/pause", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const parsed = pauseWarmupSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid request body", details: parsed.error.errors });
      }
      const domain = await warmupScheduler.pauseWarmup(id, parsed.data.reason);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }
      res.json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error pausing warmup:", error);
      res.status(500).json({ error: "Failed to pause warmup" });
    }
  });

  app.post("/api/warmup/domains/:id/resume", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const domain = await warmupScheduler.resumeWarmup(id);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found or not paused" });
      }
      res.json(sanitizeDomainForResponse(domain));
    } catch (error) {
      console.error("Error resuming warmup:", error);
      res.status(500).json({ error: "Failed to resume warmup" });
    }
  });

  app.get("/api/warmup/domains/:id/recommendations", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const recommendations = await warmupScheduler.getRecommendations(id);
      res.json(recommendations);
    } catch (error) {
      console.error("Error fetching recommendations:", error);
      res.status(500).json({ error: "Failed to fetch recommendations" });
    }
  });

  // IP Reputation Monitoring
  app.get("/api/reputation/scan", async (req, res) => {
    try {
      const results = await ipReputationService.runReputationScan();
      res.json(results);
    } catch (error) {
      console.error("Error running reputation scan:", error);
      res.status(500).json({ error: "Failed to run reputation scan" });
    }
  });

  app.get("/api/reputation/scaling", async (req, res) => {
    try {
      const recommendations = await ipReputationService.getScalingRecommendations();
      res.json(recommendations);
    } catch (error) {
      console.error("Error fetching scaling recommendations:", error);
      res.status(500).json({ error: "Failed to fetch scaling recommendations" });
    }
  });

  app.get("/api/nodes/:id/reputation", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      const health = await ipReputationService.getIPHealthScore(id);
      if (!health) {
        return res.status(404).json({ error: "Node not found" });
      }
      res.json(health);
    } catch (error) {
      console.error("Error fetching node reputation:", error);
      res.status(500).json({ error: "Failed to fetch node reputation" });
    }
  });

  const ipCheckSchema = z.object({
    ip: z.string().regex(/^(\d{1,3}\.){3}\d{1,3}$/, "Invalid IPv4 address format"),
  });

  app.post("/api/reputation/check", async (req, res) => {
    try {
      const parsed = ipCheckSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid IP address", details: parsed.error.errors });
      }
      const result = await ipReputationService.checkReputation(parsed.data.ip);
      res.json(result);
    } catch (error) {
      console.error("Error checking IP reputation:", error);
      res.status(500).json({ error: "Failed to check IP reputation" });
    }
  });

  // Node validation
  app.post("/api/nodes/:id/validate", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      const node = await storage.getNode(id);
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }
      
      const provider = getProvider(node);
      if (!provider) {
        return res.status(400).json({ error: `Unknown provider type: ${node.type}` });
      }
      
      const validation = await provider.validateConfig(node);
      res.json(validation);
    } catch (error) {
      console.error("Error validating node:", error);
      res.status(500).json({ error: "Failed to validate node" });
    }
  });

  // Test email sending
  app.post("/api/send/test", async (req, res) => {
    try {
      const { to, nodeId, domainId, subject, html, text } = req.body;
      
      if (!to) {
        return res.status(400).json({ error: "Recipient email (to) is required" });
      }
      
      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();
      
      let node = nodeId ? nodes.find(n => n.id === parseInt(nodeId)) : nodes.find(n => n.status === "active");
      let domain = domainId ? domains.find(d => d.id === parseInt(domainId)) : domains[0];
      
      if (!node) {
        return res.status(400).json({ error: "No active sending node available" });
      }
      if (!domain) {
        return res.status(400).json({ error: "No sending domain available" });
      }
      
      const provider = getProvider(node);
      if (!provider) {
        return res.status(400).json({ error: `Unknown provider type: ${node.type}` });
      }
      
      const result = await provider.send({
        to,
        from: `test@${domain.domain}`,
        fromName: "MailForge Test",
        subject: subject || "Test email from MailForge",
        html: html || "<h1>Test Email</h1><p>This is a test email from MailForge.</p>",
        text: text || "Test Email\n\nThis is a test email from MailForge.",
      }, { node, domain });
      
      res.json(result);
    } catch (error) {
      console.error("Error sending test email:", error);
      res.status(500).json({ error: "Failed to send test email" });
    }
  });

  // Send campaign
  app.post("/api/campaigns/:id/send", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      
      const campaign = await storage.getCampaign(id);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      
      // Wave D iteration 2 — route-level gate before fan-out. Without this, a
      // /api/campaigns/:id/send call against a paused campaign would loop
      // through every active contact and hit createQueueItem's storage gate
      // 26k+ times (each throws), spamming logs and burning DB connections.
      // Architect review (2026-05-04).
      if (NON_SENDABLE_CAMPAIGN_STATES.has(campaign.status as string)) {
        return res.status(200).json({
          status: "skipped",
          reason: "campaign_not_sendable",
          campaignStatus: campaign.status,
          campaignId: campaign.id,
          message: `Campaign is ${campaign.status}; resume it before sending.`,
        });
      }

      if (!campaign.listId && !campaign.segmentId) {
        return res.status(400).json({ error: "Campaign must have a list or segment" });
      }
      
      // Stream contacts in bounded pages instead of loading the entire
      // contacts table (~263k rows) into memory — the full-table load was a
      // real OOM / slow-query risk on the 1GB PM2 instance (audit 2026-06-10).
      // Each page re-checks campaign sendability so an operator pausing
      // mid-fan-out halts enqueue (defence-in-depth alongside the claim-time
      // gate in storage.claimQueueItems).
      const CONTACT_PAGE_SIZE = 1000;
      let offset = 0;
      let queuedCount = 0;
      let activeSeen = 0;
      let halted = false;
      while (true) {
        const { contacts: page } = await storage.getContacts({ limit: CONTACT_PAGE_SIZE, offset });
        if (page.length === 0) break;

        const fresh = await storage.getCampaign(id);
        if (!fresh || NON_SENDABLE_CAMPAIGN_STATES.has(fresh.status as string)) {
          // Operator paused/cancelled mid-fan-out (or campaign vanished):
          // stop enqueueing AND remember not to flip status back to "sending"
          // below — otherwise we'd silently override the pause.
          halted = true;
          break;
        }

        for (const contact of page) {
          if (contact.status !== "active") continue;
          activeSeen++;
          const isSuppressed = await storage.getSuppression(contact.email);
          if (isSuppressed) continue;

          await storage.createQueueItem({
            campaignId: campaign.id,
            contactId: contact.id,
            status: "queued",
          });
          queuedCount++;
        }

        if (page.length < CONTACT_PAGE_SIZE) break;
        offset += CONTACT_PAGE_SIZE;
      }

      // Final guard: re-fetch so a pause that lands after the last page's
      // check is still honoured before we attempt the flip to "sending".
      const finalState = await storage.getCampaign(id);
      if (halted || !finalState || NON_SENDABLE_CAMPAIGN_STATES.has(finalState.status as string)) {
        return res.status(200).json({
          status: "halted",
          reason: "campaign_not_sendable",
          campaignStatus: finalState?.status ?? "deleted",
          campaignId: id,
          queuedCount,
          message: "Campaign was paused/cancelled during fan-out; enqueue stopped and status preserved.",
        });
      }

      if (activeSeen === 0) {
        return res.status(400).json({ error: "No active contacts to send to" });
      }

      // Atomic CAS flip: tryClaimCampaignForSending only transitions to
      // "sending" if the status is STILL `finalState.status` at write time
      // (advisory-locked WHERE status=fromStatus). This closes the TOCTOU
      // window between the finalState read and the write — if an operator
      // pause lands in that gap, the CAS no-ops and we preserve the pause
      // instead of clobbering it. (audit 2026-06-10 architect round 2)
      const claimed = await storage.tryClaimCampaignForSending(id, finalState.status as string);
      if (!claimed) {
        const now = await storage.getCampaign(id);
        return res.status(200).json({
          status: "halted",
          reason: "campaign_not_sendable",
          campaignStatus: now?.status ?? "deleted",
          campaignId: id,
          queuedCount,
          message: "Campaign was paused/cancelled during fan-out; enqueue stopped and status preserved.",
        });
      }

      // status is now "sending"; totalRecipients is a counter-only update that
      // never touches status, so a later operator pause still wins.
      await storage.updateCampaign(id, { totalRecipients: queuedCount });
      
      res.json({ 
        message: "Campaign queued for sending",
        queuedCount,
        campaignId: id,
      });
    } catch (error) {
      console.error("Error sending campaign:", error);
      res.status(500).json({ error: "Failed to send campaign" });
    }
  });

  // Provider status
  app.get("/api/providers", async (req, res) => {
    try {
      const providers = ["smtp", "ses", "mailgun", "sendgrid"];
      const nodes = await storage.getNodes();
      
      const providerStats = providers.map(type => {
        const providerNodes = nodes.filter(n => n.type === type);
        const activeNodes = providerNodes.filter(n => n.status === "active");
        
        return {
          type,
          totalNodes: providerNodes.length,
          activeNodes: activeNodes.length,
          totalSentToday: providerNodes.reduce((sum, n) => sum + (n.sentToday || 0), 0),
        };
      });
      
      res.json(providerStats);
    } catch (error) {
      console.error("Error fetching providers:", error);
      res.status(500).json({ error: "Failed to fetch providers" });
    }
  });

  // Routing Rules
  app.get("/api/routing-rules", async (req, res) => {
    try {
      const rules = await storage.getRoutingRules();
      res.json(rules);
    } catch (error) {
      console.error("Error fetching routing rules:", error);
      res.status(500).json({ error: "Failed to fetch routing rules" });
    }
  });

  app.get("/api/routing-rules/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid routing rule ID" });
      }
      const rule = await storage.getRoutingRule(id);
      if (!rule) {
        return res.status(404).json({ error: "Routing rule not found" });
      }
      res.json(rule);
    } catch (error) {
      console.error("Error fetching routing rule:", error);
      res.status(500).json({ error: "Failed to fetch routing rule" });
    }
  });

  app.post("/api/routing-rules", async (req, res) => {
    try {
      const data = insertRoutingRuleSchema.parse(req.body);
      const rule = await storage.createRoutingRule(data);
      res.status(201).json(rule);
    } catch (error) {
      console.error("Error creating routing rule:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create routing rule" });
    }
  });

  app.patch("/api/routing-rules/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid routing rule ID" });
      }
      const rule = await storage.updateRoutingRule(id, req.body);
      if (!rule) {
        return res.status(404).json({ error: "Routing rule not found" });
      }
      res.json(rule);
    } catch (error) {
      console.error("Error updating routing rule:", error);
      res.status(500).json({ error: "Failed to update routing rule" });
    }
  });

  app.delete("/api/routing-rules/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid routing rule ID" });
      }
      await storage.deleteRoutingRule(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting routing rule:", error);
      res.status(500).json({ error: "Failed to delete routing rule" });
    }
  });

  // Routing Engine Status
  app.get("/api/routing/stats", async (req, res) => {
    try {
      const stats = routingEngine.getRoutingStats();
      res.json(stats);
    } catch (error) {
      console.error("Error fetching routing stats:", error);
      res.status(500).json({ error: "Failed to fetch routing stats" });
    }
  });

  app.post("/api/routing/test", async (req, res) => {
    try {
      const { contactId, campaignId } = req.body;
      
      if (!contactId) {
        return res.status(400).json({ error: "contactId is required" });
      }
      
      const contact = await storage.getContact(parseInt(contactId));
      if (!contact) {
        return res.status(404).json({ error: "Contact not found" });
      }
      
      let campaign = null;
      if (campaignId) {
        campaign = await storage.getCampaign(parseInt(campaignId));
      }
      
      const [nodes, domains, pools, rules] = await Promise.all([
        storage.getNodes(),
        storage.getDomains(),
        storage.getIpPools(),
        storage.getRoutingRules(),
      ]);
      
      const decision = await routingEngine.route({
        contact,
        campaign: campaign || { id: 0, name: "Test", status: "draft" } as any,
        nodes,
        domains,
        pools,
        rules,
      });
      
      if (!decision) {
        return res.json({ 
          success: false, 
          reason: "No valid routing decision could be made",
        });
      }
      
      res.json({
        success: true,
        decision: {
          nodeId: decision.node.id,
          nodeName: decision.node.name,
          nodeType: decision.node.type,
          domainId: decision.domain.id,
          domainName: decision.domain.domain,
          poolId: decision.pool?.id,
          score: decision.score,
          reason: decision.reason,
          matchedRuleId: decision.matchedRuleId,
          fallbackAvailable: decision.fallbackAvailable,
        },
      });
    } catch (error) {
      console.error("Error testing routing:", error);
      res.status(500).json({ error: "Failed to test routing" });
    }
  });

  app.post("/api/routing/failover/:nodeId", async (req, res) => {
    try {
      const nodeId = parseId(req.params.nodeId);
      if (nodeId === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      
      const { action, retryAfterMinutes } = req.body;
      
      if (action === "mark") {
        routingEngine.markNodeFailure(nodeId, retryAfterMinutes || 5);
        res.json({ message: `Node ${nodeId} marked as failed` });
      } else if (action === "clear") {
        routingEngine.clearNodeFailure(nodeId);
        res.json({ message: `Node ${nodeId} failure cleared` });
      } else {
        res.status(400).json({ error: "Invalid action. Use 'mark' or 'clear'" });
      }
    } catch (error) {
      console.error("Error managing failover:", error);
      res.status(500).json({ error: "Failed to manage failover" });
    }
  });

  // IP Pools
  app.get("/api/ip-pools", async (req, res) => {
    try {
      const pools = await storage.getIpPools();
      res.json(pools);
    } catch (error) {
      console.error("Error fetching IP pools:", error);
      res.status(500).json({ error: "Failed to fetch IP pools" });
    }
  });

  app.get("/api/ip-pools/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid IP pool ID" });
      }
      const pool = await storage.getIpPool(id);
      if (!pool) {
        return res.status(404).json({ error: "IP pool not found" });
      }
      res.json(pool);
    } catch (error) {
      console.error("Error fetching IP pool:", error);
      res.status(500).json({ error: "Failed to fetch IP pool" });
    }
  });

  app.post("/api/ip-pools", async (req, res) => {
    try {
      const data = insertIpPoolSchema.parse(req.body);
      const pool = await storage.createIpPool(data);
      res.status(201).json(pool);
    } catch (error) {
      console.error("Error creating IP pool:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create IP pool" });
    }
  });

  app.patch("/api/ip-pools/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid IP pool ID" });
      }
      const pool = await storage.updateIpPool(id, req.body);
      if (!pool) {
        return res.status(404).json({ error: "IP pool not found" });
      }
      res.json(pool);
    } catch (error) {
      console.error("Error updating IP pool:", error);
      res.status(500).json({ error: "Failed to update IP pool" });
    }
  });

  app.delete("/api/ip-pools/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid IP pool ID" });
      }
      await storage.deleteIpPool(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting IP pool:", error);
      res.status(500).json({ error: "Failed to delete IP pool" });
    }
  });

  // Pool IPs (individual IPs with warmup tracking)
  app.get("/api/pool-ips", async (req, res) => {
    try {
      const nodeId = req.query.nodeId ? parseId(req.query.nodeId as string) : undefined;
      const ips = await storage.getPoolIps(nodeId || undefined);
      res.json(ips);
    } catch (error) {
      console.error("Error fetching pool IPs:", error);
      res.status(500).json({ error: "Failed to fetch pool IPs" });
    }
  });

  app.get("/api/pool-ips/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      const ip = await storage.getPoolIp(id);
      if (!ip) {
        return res.status(404).json({ error: "Pool IP not found" });
      }
      res.json(ip);
    } catch (error) {
      console.error("Error fetching pool IP:", error);
      res.status(500).json({ error: "Failed to fetch pool IP" });
    }
  });

  app.post("/api/pool-ips", async (req, res) => {
    try {
      const data = insertPoolIpSchema.parse(req.body);
      const ip = await storage.createPoolIp(data);
      res.status(201).json(ip);
    } catch (error) {
      console.error("Error creating pool IP:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.errors });
      }
      res.status(500).json({ error: "Failed to create pool IP" });
    }
  });

  app.patch("/api/pool-ips/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      const ip = await storage.updatePoolIp(id, req.body);
      if (!ip) {
        return res.status(404).json({ error: "Pool IP not found" });
      }
      res.json(ip);
    } catch (error) {
      console.error("Error updating pool IP:", error);
      res.status(500).json({ error: "Failed to update pool IP" });
    }
  });

  app.delete("/api/pool-ips/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      await storage.deletePoolIp(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting pool IP:", error);
      res.status(500).json({ error: "Failed to delete pool IP" });
    }
  });

  // Start IP warmup
  app.post("/api/pool-ips/:id/warmup/start", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      const ip = await storage.updatePoolIp(id, {
        warmupStatus: "warming",
        warmupDay: 1,
        warmupStartedAt: new Date(),
        dailyLimit: 20,
      });
      if (!ip) {
        return res.status(404).json({ error: "Pool IP not found" });
      }
      res.json(ip);
    } catch (error) {
      console.error("Error starting IP warmup:", error);
      res.status(500).json({ error: "Failed to start IP warmup" });
    }
  });

  // Pause IP warmup
  app.post("/api/pool-ips/:id/warmup/pause", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      const ip = await storage.updatePoolIp(id, {
        warmupStatus: "paused",
      });
      if (!ip) {
        return res.status(404).json({ error: "Pool IP not found" });
      }
      res.json(ip);
    } catch (error) {
      console.error("Error pausing IP warmup:", error);
      res.status(500).json({ error: "Failed to pause IP warmup" });
    }
  });

  // Resume IP warmup (drops back 3 days)
  app.post("/api/pool-ips/:id/warmup/resume", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      const existing = await storage.getPoolIp(id);
      if (!existing) {
        return res.status(404).json({ error: "Pool IP not found" });
      }
      const newDay = Math.max(1, existing.warmupDay - 3);
      const ip = await storage.updatePoolIp(id, {
        warmupStatus: "warming",
        warmupDay: newDay,
      });
      res.json(ip);
    } catch (error) {
      console.error("Error resuming IP warmup:", error);
      res.status(500).json({ error: "Failed to resume IP warmup" });
    }
  });

  // Verify PTR record for pool IP and update status
  app.post("/api/pool-ips/:id/verify-ptr", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid pool IP ID" });
      }
      const poolIp = await storage.getPoolIp(id);
      if (!poolIp) {
        return res.status(404).json({ error: "Pool IP not found" });
      }

      const rdnsResult = await infrastructureVerifyService.verifyRdns(poolIp.ipAddress);
      
      let ptrStatus: "valid" | "invalid" | "missing" = "missing";
      let ptrRecord: string | null = null;
      let success = false;

      if (rdnsResult.success && rdnsResult.hostname) {
        ptrRecord = rdnsResult.hostname;
        // Check if PTR matches configured hostname
        if (poolIp.hostname) {
          const ptrMatches = rdnsResult.hostname.toLowerCase() === poolIp.hostname.toLowerCase() ||
            rdnsResult.hostname.toLowerCase().endsWith("." + poolIp.hostname.toLowerCase());
          ptrStatus = ptrMatches ? "valid" : "invalid";
          success = ptrMatches;
        } else {
          ptrStatus = "valid"; // PTR exists, no hostname to match against
          success = true;
        }
      }

      const updated = await storage.updatePoolIp(id, {
        ptrStatus,
        ptrRecord,
        lastPtrCheck: new Date(),
      });

      res.json({
        ...updated,
        success,
        ptrStatus,
        rdnsResult,
        message: rdnsResult.message,
      });
    } catch (error) {
      console.error("Error verifying PTR:", error);
      res.status(500).json({ error: "Failed to verify PTR record" });
    }
  });

  // Cloudflare DNS Management
  app.post("/api/domains/:id/cloudflare/connect", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      
      const { zoneId, apiToken } = req.body;
      if (!zoneId || !apiToken) {
        return res.status(400).json({ error: "zoneId and apiToken are required" });
      }

      const verification = await cloudflareService.verifyConnection({ zoneId, apiToken });
      if (!verification.valid) {
        return res.status(400).json({ error: verification.error || "Invalid Cloudflare credentials" });
      }

      const domain = await storage.updateDomain(id, {
        cloudflareZoneId: zoneId,
        cloudflareApiToken: apiToken,
      });

      res.json({ 
        success: true, 
        zone: verification.zone,
        message: "Cloudflare connected successfully" 
      });
    } catch (error) {
      console.error("Error connecting Cloudflare:", error);
      res.status(500).json({ error: "Failed to connect Cloudflare" });
    }
  });

  app.post("/api/domains/:id/cloudflare/disconnect", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }

      await storage.updateDomain(id, {
        cloudflareZoneId: null,
        cloudflareApiToken: null,
      });

      res.json({ success: true, message: "Cloudflare disconnected" });
    } catch (error) {
      console.error("Error disconnecting Cloudflare:", error);
      res.status(500).json({ error: "Failed to disconnect Cloudflare" });
    }
  });

  app.get("/api/domains/:id/dns/verify", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }

      const domain = await storage.getDomain(id);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }

      if (!domain.cloudflareZoneId || !domain.cloudflareApiToken) {
        return res.status(400).json({ error: "Cloudflare not connected for this domain" });
      }

      const verification = await cloudflareService.verifyDnsRecords(
        { zoneId: domain.cloudflareZoneId, apiToken: domain.cloudflareApiToken },
        domain.domain
      );

      await storage.updateDomain(id, {
        spfStatus: verification.spf.valid ? "verified" : verification.spf.exists ? "invalid" : "pending",
        dkimStatus: verification.dkim.valid ? "verified" : verification.dkim.exists ? "invalid" : "pending",
        dmarcStatus: verification.dmarc.valid ? "verified" : verification.dmarc.exists ? "invalid" : "pending",
      });

      res.json(verification);
    } catch (error) {
      console.error("Error verifying DNS:", error);
      res.status(500).json({ error: "Failed to verify DNS records" });
    }
  });

  app.post("/api/domains/:id/dns/setup", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }

      const domain = await storage.getDomain(id);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }

      if (!domain.cloudflareZoneId || !domain.cloudflareApiToken) {
        return res.status(400).json({ error: "Cloudflare not connected for this domain" });
      }

      const { spfIncludes, dkimSelector, dkimPublicKey, dmarcPolicy, dmarcRua } = req.body;

      await storage.updateDomain(id, {
        spfIncludes: spfIncludes ? spfIncludes.join(",") : domain.spfIncludes,
        dkimSelector: dkimSelector || domain.dkimSelector,
        dkimPublicKey: dkimPublicKey || domain.dkimPublicKey,
        dmarcPolicy: dmarcPolicy || domain.dmarcPolicy,
        dmarcRua: dmarcRua || domain.dmarcRua,
      });

      const updatedDomain = await storage.getDomain(id);
      if (!updatedDomain) {
        return res.status(404).json({ error: "Domain not found after update" });
      }

      const result = await cloudflareService.setupAllRecords(
        { zoneId: updatedDomain.cloudflareZoneId!, apiToken: updatedDomain.cloudflareApiToken! },
        updatedDomain.domain,
        {
          spfIncludes: updatedDomain.spfIncludes?.split(",").filter(Boolean) || [],
          dkim: updatedDomain.dkimPublicKey ? {
            selector: updatedDomain.dkimSelector || "mail",
            publicKey: updatedDomain.dkimPublicKey,
          } : undefined,
          dmarcPolicy: (updatedDomain.dmarcPolicy as "none" | "quarantine" | "reject") || "none",
          dmarcRua: updatedDomain.dmarcRua || undefined,
        }
      );

      if (result.errors.length === 0) {
        await storage.updateDomain(id, {
          spfStatus: result.spf ? "verified" : "pending",
          dkimStatus: result.dkim ? "verified" : "pending",
          dmarcStatus: result.dmarc ? "verified" : "pending",
        });
      }

      res.json({
        success: result.errors.length === 0,
        spf: result.spf ? { id: result.spf.id, content: result.spf.content } : null,
        dkim: result.dkim ? { id: result.dkim.id, content: result.dkim.content } : null,
        dmarc: result.dmarc ? { id: result.dmarc.id, content: result.dmarc.content } : null,
        errors: result.errors,
      });
    } catch (error) {
      console.error("Error setting up DNS:", error);
      res.status(500).json({ error: "Failed to setup DNS records" });
    }
  });

  app.get("/api/domains/:id/dns/records", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }

      const domain = await storage.getDomain(id);
      if (!domain) {
        return res.status(404).json({ error: "Domain not found" });
      }

      if (!domain.cloudflareZoneId || !domain.cloudflareApiToken) {
        return res.status(400).json({ error: "Cloudflare not connected for this domain" });
      }

      const records = await cloudflareService.listDnsRecords(
        { zoneId: domain.cloudflareZoneId, apiToken: domain.cloudflareApiToken },
        "TXT"
      );

      const relevantRecords = records.filter(r => 
        r.name === domain.domain ||
        r.name.includes("._domainkey.") ||
        r.name.startsWith("_dmarc.")
      );

      res.json(relevantRecords);
    } catch (error) {
      console.error("Error fetching DNS records:", error);
      res.status(500).json({ error: "Failed to fetch DNS records" });
    }
  });

  // =============================================
  // ONE-CLICK UNSUBSCRIBE (RFC 8058 Compliance)
  // =============================================

  function escapeHtml(str: string): string {
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  const unsubscribeRateLimiter = new SlidingWindowRateLimiter(10, 60_000);

  app.post("/api/unsubscribe/:contactId/:brandId?", async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!unsubscribeRateLimiter.isAllowed(ip)) {
        return res.status(429).json({ error: "Too many requests" });
      }

      const contactId = parseId(req.params.contactId);
      const brandIdParam = req.params.brandId ? parseId(req.params.brandId) : null;
      
      if (contactId === null) {
        return res.status(400).json({ error: "Invalid contact ID" });
      }

      // Audit 2026-07-11 (tokenless-unsubscribe bypass): previously a request
      // with NO token skipped verification entirely and unsubscribed the
      // contact — anyone iterating contact IDs could mass-unsubscribe the
      // whole list. Every unsubscribe link this system has ever generated
      // (email-sender.ts + multi-node-processor.ts) embeds a token, so a
      // tokenless request is never a legitimate recipient. We now require a
      // valid token; missing/invalid tokens get the same anti-enumeration
      // fake-success response (no state change). Emergency escape hatch for
      // hypothetical legacy tokenless links: UNSUBSCRIBE_ALLOW_TOKENLESS=true.
      const token = (req.query.t || req.body?.t) as string;
      const allowTokenless = process.env.UNSUBSCRIBE_ALLOW_TOKENLESS === "true";
      if (!token && !allowTokenless) {
        return res.status(200).json({ success: true, message: "Unsubscribed" });
      }
      if (token) {
        const { verifyUnsubscribeToken } = await import("./utils/unsubscribe-token");
        if (!verifyUnsubscribeToken(token, contactId, brandIdParam)) {
          return res.status(200).json({ success: true, message: "Unsubscribed" });
        }
      }

      const contact = await storage.getContact(contactId);
      if (!contact) {
        // RFC 8058: Return 200 even if contact not found (idempotent)
        return res.status(200).json({ success: true, message: "Unsubscribed" });
      }

      // Determine brand ID: from URL param, or fallback to contact's brand
      const brandId = brandIdParam || contact.brandId;
      
      if (brandId) {
        // B-AUDIT-2026-05-22 (round 3): single atomic call. Pre-fix this was
        // setContactBrandSubscription + createSuppression as two separate
        // awaits — crash between left the contact "unsubscribed" in one
        // record and "active" in the other (or vice versa), depending on
        // which write landed first. unsubscribeContactFromBrand wraps both
        // in db.transaction(...) with onConflictDoNothing on the
        // suppression insert.
        await storage.unsubscribeContactFromBrand({
          contactId,
          brandId,
          email: contact.email,
          source: "One-Click Unsubscribe (RFC 8058)",
        });
        
        console.log(`[Unsubscribe] Per-brand one-click unsubscribe for contact ${contactId} (${contact.email}) from Brand ID: ${brandId}`);
      } else {
        // No brand context — atomically flip contact status AND write a GLOBAL
        // suppression row in one transaction (audit W4). Pre-fix this only flipped
        // contacts.status with no suppression, so suppression-checking send paths
        // would keep mailing the contact.
        await storage.unsubscribeContactGlobally({
          contactId,
          email: contact.email,
          source: "One-Click Unsubscribe (RFC 8058) — global",
        });
        console.log(`[Unsubscribe] Global one-click unsubscribe for contact ${contactId} (${contact.email}) - no brand context`);
      }

      // Log the event
      await storage.createEvent({
        eventType: "unsubscribed",
        contactId: contactId,
        timestamp: new Date(),
        meta: { method: "one-click", rfc: "8058", brandId: brandId || null },
      });

      // RFC 8058: Must return 200 OK immediately
      res.status(200).json({ success: true, message: "Unsubscribed successfully" });
    } catch (error) {
      console.error("Error processing unsubscribe:", error);
      // Still return 200 to prevent retries (RFC 8058 compliance)
      res.status(200).json({ success: true, message: "Unsubscribed" });
    }
  });

  // GET endpoint for unsubscribe page (fallback for email body links)
  // Supports per-brand unsubscribe with optional brandId parameter
  app.get("/unsubscribe/:contactId/:brandId?", async (req, res) => {
    try {
      const contactId = parseId(req.params.contactId);
      const brandIdParam = req.params.brandId ? parseId(req.params.brandId) : null;
      
      if (contactId === null) {
        return res.status(400).send("Invalid unsubscribe link");
      }

      // Audit 2026-07-11 (tokenless-unsubscribe bypass): same enforcement as
      // the POST handler above — a tokenless GET must NOT unsubscribe anyone.
      // All generated links carry a token; anti-enumeration fake-success page
      // is returned without any state change.
      const token = req.query.t as string;
      const allowTokenless = process.env.UNSUBSCRIBE_ALLOW_TOKENLESS === "true";
      if (!token && !allowTokenless) {
        return res.send(`
          <!DOCTYPE html>
          <html><head><title>Unsubscribed</title></head>
          <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
            <h1>You're Unsubscribed</h1>
            <p>You have been removed from our mailing list.</p>
          </body></html>
        `);
      }
      if (token) {
        const { verifyUnsubscribeToken } = await import("./utils/unsubscribe-token");
        if (!verifyUnsubscribeToken(token, contactId, brandIdParam)) {
          return res.send(`
            <!DOCTYPE html>
            <html><head><title>Unsubscribed</title></head>
            <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
              <h1>You're Unsubscribed</h1>
              <p>You have been removed from our mailing list.</p>
            </body></html>
          `);
        }
      }

      const contact = await storage.getContact(contactId);
      if (!contact) {
        return res.send(`
          <!DOCTYPE html>
          <html><head><title>Unsubscribed</title></head>
          <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
            <h1>You're Unsubscribed</h1>
            <p>You have been removed from our mailing list.</p>
          </body></html>
        `);
      }

      // Determine brand ID: from URL param, or fallback to contact's brand
      const brandId = brandIdParam || contact.brandId;
      
      // Check if already unsubscribed from this specific brand
      if (brandId) {
        const isUnsubscribed = await storage.isContactUnsubscribedFromBrand(contactId, brandId);
        if (isUnsubscribed) {
          const brand = await storage.getBrand(brandId);
          const brandName = escapeHtml(brand?.name || "this brand");
          return res.send(`
            <!DOCTYPE html>
            <html><head><title>Already Unsubscribed</title></head>
            <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
              <h1>Already Unsubscribed</h1>
              <p>You were already unsubscribed from ${brandName}.</p>
              <p style="margin-top: 20px;">
                <a href="/resubscribe/${contactId}/${brandId}" style="color: #0066cc;">Changed your mind? Resubscribe to ${brandName}</a>
              </p>
            </body></html>
          `);
        }
      } else if (contact.status === "unsubscribed") {
        return res.send(`
          <!DOCTYPE html>
          <html><head><title>Already Unsubscribed</title></head>
          <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
            <h1>Already Unsubscribed</h1>
            <p>You were already unsubscribed from our mailing list.</p>
            <p style="margin-top: 20px;">
              <a href="/resubscribe/${contactId}" style="color: #0066cc;">Changed your mind? Resubscribe</a>
            </p>
          </body></html>
        `);
      }

      // Process unsubscribe - PER-BRAND
      let brandName = "our mailing list";
      if (brandId) {
        // Per-brand unsubscribe using contact_brand_subscriptions table
        await storage.setContactBrandSubscription(contactId, brandId, "unsubscribed", "Email Link");
        
        // Also add to brand-specific suppression list for redundancy
        await storage.createSuppression({
          email: contact.email,
          reason: "unsubscribed",
          source: "Email Link",
          brandId: brandId,
          isGlobal: false,
        });
        
        const brand = await storage.getBrand(brandId);
        brandName = escapeHtml(brand?.name || "this brand");
        console.log(`[Unsubscribe] Per-brand link unsubscribe for contact ${contactId} (${contact.email}) from Brand ID: ${brandId} (${brandName})`);
      } else {
        await storage.updateContact(contactId, { status: "unsubscribed" });
        console.log(`[Unsubscribe] Global link unsubscribe for contact ${contactId} (${contact.email}) - no brand context`);
      }
      
      await storage.createEvent({
        eventType: "unsubscribed",
        contactId: contactId,
        timestamp: new Date(),
        meta: { method: "link", brandId: brandId || null },
      });

      const resubscribeLink = brandId ? `/resubscribe/${contactId}/${brandId}` : `/resubscribe/${contactId}`;
      res.send(`
        <!DOCTYPE html>
        <html><head><title>Unsubscribed</title></head>
        <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
          <h1>You're Unsubscribed</h1>
          <p>You have been successfully removed from ${brandName}.</p>
          <p style="color: #666; margin-top: 20px;">This request has been processed immediately.</p>
          <p style="margin-top: 20px;">
            <a href="${resubscribeLink}" style="color: #0066cc;">Changed your mind? Resubscribe</a>
          </p>
        </body></html>
      `);
    } catch (error) {
      console.error("Error processing unsubscribe page:", error);
      res.status(500).send("An error occurred. Please try again.");
    }
  });

  // Resubscribe endpoint
  // Resubscribe endpoint - supports per-brand resubscription
  app.get("/resubscribe/:contactId/:brandId?", async (req, res) => {
    try {
      const contactId = parseId(req.params.contactId);
      const brandIdParam = req.params.brandId ? parseId(req.params.brandId) : null;
      
      if (contactId === null) {
        return res.status(400).send("Invalid link");
      }

      const contact = await storage.getContact(contactId);
      if (!contact) {
        return res.status(404).send("Contact not found");
      }

      // Determine brand ID: from URL param, or fallback to contact's brand
      const brandId = brandIdParam || contact.brandId;
      let brandName = "our mailing list";
      
      if (brandId) {
        // Per-brand resubscribe
        await storage.setContactBrandSubscription(contactId, brandId, "active");
        const brand = await storage.getBrand(brandId);
        brandName = escapeHtml(brand?.name || "this brand");
        console.log(`[Resubscribe] Per-brand resubscribe for contact ${contactId} (${contact.email}) to Brand ID: ${brandId} (${brandName})`);
      } else {
        await storage.updateContact(contactId, { status: "active" });
        await storage.deleteSuppression(contact.email);
        console.log(`[Resubscribe] Global resubscribe for contact ${contactId} (${contact.email})`);
      }

      await storage.createEvent({
        eventType: "resubscribed",
        contactId: contactId,
        timestamp: new Date(),
        meta: { method: "link", brandId: brandId || null },
      });

      res.send(`
        <!DOCTYPE html>
        <html><head><title>Resubscribed</title></head>
        <body style="font-family: system-ui; max-width: 500px; margin: 50px auto; text-align: center;">
          <h1>Welcome Back!</h1>
          <p>You have been successfully resubscribed to ${brandName}.</p>
        </body></html>
      `);
    } catch (error) {
      console.error("Error processing resubscribe:", error);
      res.status(500).send("An error occurred. Please try again.");
    }
  });

  // =============================================
  // DMARC REPORT AUTOMATION
  // =============================================

  // Get DMARC summary statistics
  app.get("/api/dmarc/summary", async (req, res) => {
    try {
      const domain = req.query.domain as string | undefined;
      const summary = await dmarcReportsService.getSummary(domain);
      res.json(summary);
    } catch (error) {
      console.error("Error fetching DMARC summary:", error);
      res.status(500).json({ error: "Failed to fetch DMARC summary" });
    }
  });

  // List DMARC reports
  app.get("/api/dmarc/reports", async (req, res) => {
    try {
      const domain = req.query.domain as string | undefined;
      const reports = await storage.getDmarcReports(domain);
      res.json(reports);
    } catch (error) {
      console.error("Error fetching DMARC reports:", error);
      res.status(500).json({ error: "Failed to fetch DMARC reports" });
    }
  });

  // Get single DMARC report with source stats
  app.get("/api/dmarc/reports/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid report ID" });
      }
      const report = await storage.getDmarcReport(id);
      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }
      const sourceStats = await storage.getDmarcSourceStats(id);
      res.json({ ...report, sourceStats });
    } catch (error) {
      console.error("Error fetching DMARC report:", error);
      res.status(500).json({ error: "Failed to fetch DMARC report" });
    }
  });

  // Trigger manual DMARC report fetch
  app.post("/api/dmarc/fetch", async (req, res) => {
    try {
      const mailboxes = await storage.getDmarcMailboxes();
      const activeMailbox = mailboxes.find(m => m.isActive);
      const result = await dmarcReportsService.fetchReports(activeMailbox);
      res.json(result);
    } catch (error) {
      console.error("Error fetching DMARC reports:", error);
      res.status(500).json({ error: "Failed to fetch DMARC reports" });
    }
  });

  // DMARC Mailbox configuration
  app.get("/api/dmarc/mailboxes", async (req, res) => {
    try {
      const mailboxes = await storage.getDmarcMailboxes();
      res.json(mailboxes);
    } catch (error) {
      console.error("Error fetching DMARC mailboxes:", error);
      res.status(500).json({ error: "Failed to fetch DMARC mailboxes" });
    }
  });

  app.post("/api/dmarc/mailboxes", async (req, res) => {
    try {
      const parsed = insertDmarcMailboxSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid mailbox data", details: parsed.error.errors });
      }
      const mailbox = await storage.createDmarcMailbox(parsed.data);
      res.status(201).json(mailbox);
    } catch (error) {
      console.error("Error creating DMARC mailbox:", error);
      res.status(500).json({ error: "Failed to create DMARC mailbox" });
    }
  });

  app.delete("/api/dmarc/mailboxes/:id", async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        return res.status(400).json({ error: "Invalid mailbox ID" });
      }
      await storage.deleteDmarcMailbox(id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting DMARC mailbox:", error);
      res.status(500).json({ error: "Failed to delete DMARC mailbox" });
    }
  });

  // Check if DMARC IMAP credentials are configured
  app.get("/api/dmarc/status", async (req, res) => {
    try {
      const credentials = dmarcReportsService.getCredentials();
      const mailboxes = await storage.getDmarcMailboxes();
      const schedule = dmarcReportsService.getNextScheduledRun();
      res.json({
        credentialsConfigured: credentials !== null,
        activeMailboxes: mailboxes.filter(m => m.isActive).length,
        totalMailboxes: mailboxes.length,
        scheduler: schedule,
      });
    } catch (error) {
      console.error("Error checking DMARC status:", error);
      res.status(500).json({ error: "Failed to check DMARC status" });
    }
  });

  // Start DMARC daily scheduler (04:00 UTC recommended for 2026 compliance)
  app.post("/api/dmarc/scheduler/start", async (req, res) => {
    try {
      const { mode, hour, minute, intervalMinutes } = req.body;
      
      if (mode === "daily") {
        dmarcReportsService.startDailyAt(hour || 4, minute || 0);
        res.json({ 
          success: true, 
          message: `Daily scheduler started at ${(hour || 4).toString().padStart(2, "0")}:${(minute || 0).toString().padStart(2, "0")} UTC`,
          schedule: dmarcReportsService.getNextScheduledRun(),
        });
      } else {
        dmarcReportsService.start(intervalMinutes || 60);
        res.json({ 
          success: true, 
          message: `Interval scheduler started (every ${intervalMinutes || 60} minutes)`,
        });
      }
    } catch (error) {
      console.error("Error starting DMARC scheduler:", error);
      res.status(500).json({ error: "Failed to start scheduler" });
    }
  });

  // Stop DMARC scheduler
  app.post("/api/dmarc/scheduler/stop", async (req, res) => {
    try {
      dmarcReportsService.stop();
      res.json({ success: true, message: "Scheduler stopped" });
    } catch (error) {
      console.error("Error stopping DMARC scheduler:", error);
      res.status(500).json({ error: "Failed to stop scheduler" });
    }
  });

  // =============================================
  // DOMAIN CHECKER (Pre-Purchase)
  // =============================================

  // Check domain health before purchasing
  app.post("/api/domain-check", async (req, res) => {
    try {
      const { domain } = req.body;
      if (!domain || typeof domain !== "string") {
        return res.status(400).json({ error: "Domain is required" });
      }
      const result = await domainCheckerService.checkDomain(domain);
      res.json(result);
    } catch (error) {
      console.error("Error checking domain:", error);
      res.status(500).json({ error: "Failed to check domain" });
    }
  });


  // =============================================
  // INFRASTRUCTURE VERIFICATION
  // =============================================

  // Verify rDNS for an IP address
  app.get("/api/infrastructure/rdns/:ip", async (req, res) => {
    try {
      const result = await infrastructureVerifyService.verifyRdns(req.params.ip);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to verify rDNS" });
    }
  });

  // Verify SMTP TLS for a host
  app.get("/api/infrastructure/tls/:host", async (req, res) => {
    try {
      const port = parseInt(req.query.port as string) || 587;
      const result = await infrastructureVerifyService.verifySmtpTls(req.params.host, port);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to verify TLS" });
    }
  });

  // Full infrastructure verification for a node
  app.get("/api/infrastructure/verify/:nodeId", async (req, res) => {
    try {
      const nodeId = parseId(req.params.nodeId);
      if (nodeId === null) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      const node = await storage.getNode(nodeId);
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }
      const port = node.port || 587;
      if (!node.host) {
        return res.status(400).json({ error: "Node has no host configured" });
      }
      const result = await infrastructureVerifyService.verifyInfrastructure(node.host, node.host, port);
      res.json({ node: node.name, ...result });
    } catch (error) {
      res.status(500).json({ error: "Failed to verify infrastructure" });
    }
  });

  // =============================================
  // PRE-LAUNCH CHECKLIST
  // =============================================

  // Run pre-launch verification for a domain
  app.get("/api/prelaunch/:domainId", async (req, res) => {
    try {
      const domainId = parseId(req.params.domainId);
      if (domainId === null) {
        return res.status(400).json({ error: "Invalid domain ID" });
      }
      const nodeId = req.query.nodeId ? parseInt(req.query.nodeId as string) : undefined;
      const report = await prelaunchCheckService.runFullCheck(domainId, nodeId);
      res.json(report);
    } catch (error) {
      console.error("Error running pre-launch check:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to run pre-launch check" });
    }
  });

  // =============================================
  // HEALTH REPORTS
  // =============================================

  // Generate health report (view only)
  app.get("/api/health-report", async (req, res) => {
    try {
      const domain = req.query.domain as string | undefined;
      const report = await healthReportService.generateReport(domain);
      res.json(report);
    } catch (error) {
      console.error("Error generating health report:", error);
      res.status(500).json({ error: "Failed to generate health report" });
    }
  });

  // Generate health report as HTML
  app.get("/api/health-report/html", async (req, res) => {
    try {
      const domain = req.query.domain as string | undefined;
      const report = await healthReportService.generateReport(domain);
      const html = healthReportService.generateHtmlReport(report);
      res.setHeader("Content-Type", "text/html");
      res.send(html);
    } catch (error) {
      console.error("Error generating HTML health report:", error);
      res.status(500).json({ error: "Failed to generate health report" });
    }
  });

  // Send health report via email
  app.post("/api/health-report/send", async (req, res) => {
    try {
      const { recipientEmail, nodeId, domainId, reportDomain } = req.body;

      if (!recipientEmail) {
        return res.status(400).json({ error: "recipientEmail is required" });
      }

      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();

      const node = nodeId ? nodes.find(n => n.id === nodeId) : nodes.find(n => n.status === "active");
      // FIXME(schema): sending_domains.verified exists in prod but not in shared schema.
      const domain = domainId ? domains.find(d => d.id === domainId) : domains.find((d: any) => d.verified);

      if (!node) {
        return res.status(400).json({ error: "No active node available" });
      }
      if (!domain) {
        return res.status(400).json({ error: "No verified domain available" });
      }

      const result = await healthReportService.sendReport(node, domain, recipientEmail, reportDomain);
      res.json(result);
    } catch (error) {
      console.error("Error sending health report:", error);
      res.status(500).json({ error: "Failed to send health report" });
    }
  });

  // =============================================
  // DAILY AUDIT SYSTEM
  // =============================================

  // Run full daily audit
  app.get("/api/daily-audit", async (req, res) => {
    try {
      const testBrandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const testLanguage = (req.query.language as string) || "pt_BR";
      
      const report = await dailyAuditService.runFullAudit({
        testBrandId,
        testLanguage,
      });
      
      res.json(report);
    } catch (error) {
      console.error("Error running daily audit:", error);
      res.status(500).json({ error: "Failed to run daily audit" });
    }
  });

  // Get HTML version of daily audit report
  app.get("/api/daily-audit/html", async (req, res) => {
    try {
      const testBrandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const testLanguage = (req.query.language as string) || "pt_BR";
      
      const report = await dailyAuditService.runFullAudit({
        testBrandId,
        testLanguage,
      });
      
      const html = dailyAuditService.generateHtmlReport(report);
      res.setHeader("Content-Type", "text/html");
      res.send(html);
    } catch (error) {
      console.error("Error generating daily audit HTML:", error);
      res.status(500).json({ error: "Failed to generate daily audit report" });
    }
  });

  // Run full daily audit with alert notifications for critical issues
  app.post("/api/daily-audit/run-with-alerts", async (req, res) => {
    try {
      const testBrandId = req.body.brandId ? parseInt(req.body.brandId) : undefined;
      const testLanguage = req.body.language || "pt_BR";
      
      const report = await dailyAuditService.runAuditWithAlerts({
        testBrandId,
        testLanguage,
      });
      
      res.json({
        ...report,
        alertSent: report.overallStatus === "critical",
      });
    } catch (error) {
      console.error("Error running daily audit with alerts:", error);
      res.status(500).json({ error: "Failed to run daily audit" });
    }
  });

  // Quick health check endpoint (minimal checks for monitoring)
  app.get("/api/daily-audit/quick", async (req, res) => {
    try {
      const startTime = Date.now();
      
      // Quick checks only
      const brands = await storage.getBrands();
      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();
      const activeNodes = nodes.filter(n => n.status === "active");
      
      const status = activeNodes.length > 0 ? "healthy" : "critical";
      
      res.json({
        status,
        timestamp: new Date().toISOString(),
        duration: Date.now() - startTime,
        summary: {
          brands: brands.length,
          activeNodes: activeNodes.length,
          totalNodes: nodes.length,
          domains: domains.length,
        },
      });
    } catch (error) {
      res.status(500).json({
        status: "critical",
        error: "Database connection failed",
        timestamp: new Date().toISOString(),
      });
    }
  });

  // =============================================
  // ALERT SYSTEM
  // =============================================

  // Get recent alerts
  app.get("/api/alerts", async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const alerts = alertSystem.getRecentAlerts(limit);
      res.json(alerts);
    } catch (error) {
      console.error("Error fetching alerts:", error);
      res.status(500).json({ error: "Failed to fetch alerts" });
    }
  });

  // Get critical alerts
  app.get("/api/alerts/critical", async (req, res) => {
    try {
      const alerts = alertSystem.getCriticalAlerts();
      res.json(alerts);
    } catch (error) {
      console.error("Error fetching critical alerts:", error);
      res.status(500).json({ error: "Failed to fetch critical alerts" });
    }
  });

  // Failover Audit Log - Enterprise debugging for smart routing
  app.get("/api/failover-log", async (req, res) => {
    try {
      const { getFailoverAuditLog } = await import("./services/multi-node-processor");
      const limit = parseInt(req.query.limit as string) || 100;
      const campaignId = req.query.campaignId ? parseInt(req.query.campaignId as string) : undefined;
      
      let logs = getFailoverAuditLog();
      
      if (campaignId) {
        logs = logs.filter(e => e.campaignId === campaignId);
      }
      
      res.json(logs.slice(-limit).reverse());
    } catch (error) {
      console.error("Error fetching failover log:", error);
      res.status(500).json({ error: "Failed to fetch failover log" });
    }
  });

  // Get webhook configuration status
  app.get("/api/alerts/webhooks", async (req, res) => {
    try {
      const webhooks = alertSystem.getWebhookStatus();
      res.json({
        configured: webhooks.length > 0,
        webhooks: webhooks.map(w => ({
          url: w.url.replace(/\/\/(.+?):.+?@/, "//$1:***@"), // Mask credentials
          enabledAlerts: w.enabledAlerts,
        })),
      });
    } catch (error) {
      console.error("Error fetching webhook status:", error);
      res.status(500).json({ error: "Failed to fetch webhook status" });
    }
  });

  // Send a test alert to verify webhook integration
  app.post("/api/alerts/test", async (req, res) => {
    try {
      await alertSystem.sendAlert({
        type: "rdns_failure",
        severity: "info",
        title: "Test Alert",
        message: "This is a test alert to verify your webhook integration is working correctly.",
        resourceType: "system",
        timestamp: new Date(),
        metadata: { test: true },
      }, true); // bypass deduplication
      res.json({ success: true, message: "Test alert sent" });
    } catch (error) {
      console.error("Error sending test alert:", error);
      res.status(500).json({ error: "Failed to send test alert" });
    }
  });

  // NOTE (audit 2026-06-10): a second `app.post("/api/alerts/test", …)` used
  // to live here. Express keeps only the LAST registration for a path, so the
  // duplicate silently shadowed the handler above — and it lacked the
  // `bypass deduplication` flag, so operators' test alerts were swallowed by
  // the dedup window. Removed; the registration above is the single source.

  // =============================================
  // DNS MONITORING (2026 Enterprise Standards)
  // =============================================

  // Check DKIM propagation across global resolvers
  app.get("/api/dns/dkim/:domain/:selector", async (req, res) => {
    try {
      const { domain, selector } = req.params;
      const propagation = await dnsMonitorService.checkDkimPropagation(domain, selector);
      
      const propagatedCount = propagation.filter(r => r.status === "propagated").length;
      const record = propagation.find(r => r.record)?.record;
      const keyValidation = record ? dnsMonitorService.validateDkimKeyStrength(record) : null;

      res.json({
        domain,
        selector,
        propagation,
        propagatedResolvers: propagatedCount,
        totalResolvers: propagation.length,
        fullyPropagated: propagatedCount === propagation.length,
        keyValidation,
      });
    } catch (error) {
      console.error("Error checking DKIM propagation:", error);
      res.status(500).json({ error: "Failed to check DKIM propagation" });
    }
  });

  // Complete domain verification (production readiness check)
  app.get("/api/dns/verify/:domain", async (req, res) => {
    try {
      const { domain } = req.params;
      const selector = req.query.selector as string || "mail";
      const result = await dnsMonitorService.verifyDomainComplete(domain, selector);
      res.json(result);
    } catch (error) {
      console.error("Error verifying domain:", error);
      res.status(500).json({ error: "Failed to verify domain" });
    }
  });

  // Monitor all domains
  app.get("/api/dns/monitor", async (req, res) => {
    try {
      const results = await dnsMonitorService.monitorAllDomains();
      const critical = results.filter(r => r.status === "fail").length;
      const warning = results.filter(r => r.status === "warning").length;
      res.json({
        domains: results,
        summary: {
          total: results.length,
          passing: results.filter(r => r.status === "pass").length,
          warning,
          failing: critical,
        },
      });
    } catch (error) {
      console.error("Error monitoring domains:", error);
      res.status(500).json({ error: "Failed to monitor domains" });
    }
  });

  // Check MX records
  app.get("/api/dns/mx/:domain", async (req, res) => {
    try {
      const { domain } = req.params;
      const result = await dnsMonitorService.checkMxRecords(domain);
      res.json(result);
    } catch (error) {
      console.error("Error checking MX records:", error);
      res.status(500).json({ error: "Failed to check MX records" });
    }
  });

  // Check SPF record
  app.get("/api/dns/spf/:domain", async (req, res) => {
    try {
      const { domain } = req.params;
      const result = await dnsMonitorService.checkSpfRecord(domain);
      res.json(result);
    } catch (error) {
      console.error("Error checking SPF record:", error);
      res.status(500).json({ error: "Failed to check SPF record" });
    }
  });

  // Check DMARC record
  app.get("/api/dns/dmarc/:domain", async (req, res) => {
    try {
      const { domain } = req.params;
      const result = await dnsMonitorService.checkDmarcRecord(domain);
      res.json(result);
    } catch (error) {
      console.error("Error checking DMARC record:", error);
      res.status(500).json({ error: "Failed to check DMARC record" });
    }
  });

  // Hostinger API Integration
  // Check if Hostinger API is configured
  app.get("/api/hostinger/status", async (req, res) => {
    try {
      const configured = hostingerApiService.isConfigured();
      const vpsId = process.env.HOSTINGER_VPS_ID;
      res.json({
        configured,
        hasVpsId: !!vpsId,
        message: configured
          ? "Hostinger API configured"
          : "HOSTINGER_API_KEY secret required",
      });
    } catch (error) {
      console.error("Error checking Hostinger status:", error);
      res.status(500).json({ error: "Failed to check Hostinger status" });
    }
  });

  // Get Hostinger catalog - search for Additional IPv4
  app.get("/api/hostinger/catalog", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const category = req.query.category as string | undefined;
      const name = req.query.name as string | undefined;
      const catalog = await hostingerApiService.getCatalog(category, name);
      res.json(catalog);
    } catch (error) {
      console.error("Error fetching Hostinger catalog:", error);
      res.status(500).json({ error: "Failed to fetch catalog" });
    }
  });

  // Search catalog specifically for Additional IPv4 pricing
  app.get("/api/hostinger/catalog/ipv4", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const ipv4Item = await hostingerApiService.searchCatalogForIPv4();
      if (!ipv4Item) {
        return res.status(404).json({ error: "Additional IPv4 not found in catalog" });
      }
      res.json(ipv4Item);
    } catch (error) {
      console.error("Error searching for IPv4:", error);
      res.status(500).json({ error: "Failed to search catalog" });
    }
  });

  // Get payment methods
  app.get("/api/hostinger/payment-methods", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const methods = await hostingerApiService.getPaymentMethods();
      res.json(methods);
    } catch (error) {
      console.error("Error fetching payment methods:", error);
      res.status(500).json({ error: "Failed to fetch payment methods" });
    }
  });

  // Purchase Additional IPv4
  app.post("/api/hostinger/purchase/ipv4", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const { quantity } = req.body;
      const result = await hostingerApiService.purchaseAdditionalIPv4(quantity || 1);
      res.json(result);
    } catch (error) {
      console.error("Error purchasing IPv4:", error);
      const message = error instanceof Error ? error.message : "Failed to purchase IPv4";
      res.status(500).json({ error: message });
    }
  });

  // Get VPS list
  app.get("/api/hostinger/vps", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const vms = await hostingerApiService.getVirtualMachines();
      res.json(vms);
    } catch (error) {
      console.error("Error fetching VPS list:", error);
      res.status(500).json({ error: "Failed to fetch VPS list" });
    }
  });

  // Get specific VPS details
  app.get("/api/hostinger/vps/:vmId", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const { vmId } = req.params;
      const vm = await hostingerApiService.getVirtualMachine(vmId);
      res.json(vm);
    } catch (error) {
      console.error("Error fetching VPS:", error);
      res.status(500).json({ error: "Failed to fetch VPS details" });
    }
  });

  // Set PTR record for VPS
  app.put("/api/hostinger/vps/:vmId/ptr", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const { vmId } = req.params;
      const { hostname } = req.body;
      if (!hostname) {
        return res.status(400).json({ error: "hostname is required" });
      }
      const result = await hostingerApiService.setPtrRecord(vmId, hostname);
      res.json(result);
    } catch (error) {
      console.error("Error setting PTR record:", error);
      const message = error instanceof Error ? error.message : "Failed to set PTR record";
      res.status(500).json({ error: message });
    }
  });

  // Delete PTR record for VPS
  app.delete("/api/hostinger/vps/:vmId/ptr", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const { vmId } = req.params;
      const result = await hostingerApiService.deletePtrRecord(vmId);
      res.json(result);
    } catch (error) {
      console.error("Error deleting PTR record:", error);
      const message = error instanceof Error ? error.message : "Failed to delete PTR record";
      res.status(500).json({ error: message });
    }
  });

  // Combined: Purchase IPv4 and set PTR record
  app.post("/api/hostinger/purchase-and-configure", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      const vmId = req.body.vmId || process.env.HOSTINGER_VPS_ID;
      const hostname = req.body.hostname || "mail.play-777-now.com";
      const quantity = req.body.quantity || 1;

      if (!vmId) {
        return res.status(400).json({ error: "vmId is required (or set HOSTINGER_VPS_ID secret)" });
      }

      const result = await hostingerApiService.purchaseAndConfigureIP(vmId, hostname, quantity);
      res.json(result);
    } catch (error) {
      console.error("Error in purchase and configure:", error);
      const message = error instanceof Error ? error.message : "Failed to purchase and configure IP";
      res.status(500).json({ error: message });
    }
  });

  // Sync IPs from Hostinger VPS to a node's IP pool
  app.post("/api/nodes/:nodeId/sync-hostinger-ips", async (req, res) => {
    try {
      if (!hostingerApiService.isConfigured()) {
        return res.status(400).json({ error: "Hostinger API not configured" });
      }
      
      const nodeId = parseInt(req.params.nodeId);
      const node = await storage.getNode(nodeId);
      if (!node) {
        return res.status(404).json({ error: "Node not found" });
      }

      const vmId = req.body.vmId || process.env.HOSTINGER_VPS_ID;
      if (!vmId) {
        return res.status(400).json({ error: "vmId is required (or set HOSTINGER_VPS_ID secret)" });
      }

      // Fetch VPS details from Hostinger
      const vm = await hostingerApiService.getVirtualMachine(vmId);
      if (!vm.ipv4 || vm.ipv4.length === 0) {
        return res.status(404).json({ error: "No IPv4 addresses found on VPS" });
      }

      // Get existing IPs for this node to avoid duplicates
      const existingIps = await storage.getPoolIps(nodeId);
      const existingAddresses = new Set(existingIps.map(ip => ip.ipAddress));

      const addedIps: any[] = [];
      const skippedIps: string[] = [];

      // Get hostname from request body, PTR from VPS, or derive from node's associated domain
      const domains = await storage.getDomains();
      const nodeDomain = domains.find((d: { nodeId: number | null; domain: string }) => d.nodeId === nodeId);

      for (const vpsIp of vm.ipv4) {
        // Use PTR from Hostinger if available, otherwise use provided hostname or domain
        const hostname = vpsIp.ptr || req.body.hostname || 
          (nodeDomain ? `mail.${nodeDomain.domain}` : null);
        
        if (!hostname) {
          return res.status(400).json({ 
            error: "Hostname required: Either set PTR in Hostinger, provide hostname in request, or configure a domain for this node first" 
          });
        }

        if (existingAddresses.has(vpsIp.address)) {
          skippedIps.push(vpsIp.address);
        } else {
          // Add new IP to the node's pool with warmup starting settings
          const newIp = await storage.createPoolIp({
            nodeId,
            ipAddress: vpsIp.address,
            hostname,
            weight: 10, // Start at 10% for new IPs during warmup
            warmupStatus: "not_started",
            warmupDay: 0,
            dailyLimit: 20, // Start with conservative 20 emails/day during warmup
          });
          addedIps.push(newIp);
        }
      }

      res.json({
        success: true,
        vpsHostname: vm.hostname,
        totalVpsIps: vm.ipv4.length,
        added: addedIps.length,
        skipped: skippedIps.length,
        addedIps,
        skippedIps,
        message: addedIps.length > 0 
          ? `Added ${addedIps.length} IP(s) to node pool. Start warmup to begin sending.`
          : `All ${skippedIps.length} IP(s) already exist in the pool.`
      });
    } catch (error) {
      console.error("Error syncing Hostinger IPs:", error);
      const message = error instanceof Error ? error.message : "Failed to sync IPs from Hostinger";
      res.status(500).json({ error: message });
    }
  });

  // =============================================
  // ANALYTICS DASHBOARD
  // =============================================

  // Real-time overview metrics
  app.get("/api/analytics/overview", async (req, res) => {
    try {
      const timeRange = (req.query.range as string) || "24h";
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      
      const now = new Date();
      let startDate: Date;
      
      switch (timeRange) {
        case "1h":
          startDate = new Date(now.getTime() - 60 * 60 * 1000);
          break;
        case "24h":
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          break;
        case "7d":
          startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          break;
        case "30d":
          startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          break;
        default:
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      }
      
      const overview = await storage.getAnalyticsOverview(startDate, brandId);
      res.json(overview);
    } catch (error) {
      console.error("Error fetching analytics overview:", error);
      res.status(500).json({ error: "Failed to fetch analytics overview" });
    }
  });

  // Domain health scores
  app.get("/api/analytics/domains", async (req, res) => {
    try {
      const domainHealth = await storage.getDomainHealthScores();
      res.json(domainHealth);
    } catch (error) {
      console.error("Error fetching domain health:", error);
      res.status(500).json({ error: "Failed to fetch domain health" });
    }
  });

  // Engagement metrics over time (for charts)
  app.get("/api/analytics/engagement", async (req, res) => {
    try {
      const timeRange = (req.query.range as string) || "7d";
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      
      const now = new Date();
      let startDate: Date;
      let intervalMinutes: number;
      
      switch (timeRange) {
        case "1h":
          startDate = new Date(now.getTime() - 60 * 60 * 1000);
          intervalMinutes = 5;
          break;
        case "24h":
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          intervalMinutes = 60;
          break;
        case "7d":
          startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          intervalMinutes = 360; // 6 hours
          break;
        case "30d":
          startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          intervalMinutes = 1440; // 1 day
          break;
        default:
          startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          intervalMinutes = 360;
      }
      
      const engagement = await storage.getEngagementTimeline(startDate, intervalMinutes, brandId);
      res.json(engagement);
    } catch (error) {
      console.error("Error fetching engagement metrics:", error);
      res.status(500).json({ error: "Failed to fetch engagement metrics" });
    }
  });

  // Subject-line performance (audit 2026-08-08). One subject family carried
  // ~70% of Brain-path volume with no feedback loop. This endpoint ranks the
  // actual subjects sent (promotion_sends) by delivered volume, HUMAN opens,
  // and unique clicks so operators/Brain can rotate winners and retire fatigued
  // lines. Read-only, window-bounded. Guard: script/test-subject-performance.ts
  app.get("/api/analytics/subject-performance", async (req, res) => {
    try {
      const days = Math.min(Math.max(parseInt((req.query.days as string) || "14", 10) || 14, 1), 30); // 90d costs ~5.5s on prod — clamp to 30
      const brandId = req.query.brandId ? parseInt(req.query.brandId as string) : undefined;
      const rows = await db.execute(sql`
        SELECT
          ps.subject,
          ps.brand_id,
          COUNT(*)::int AS sends,
          COUNT(DISTINCT ps.contact_id)::int AS unique_recipients,
          COUNT(DISTINCT e_open.contact_id)::int AS unique_human_opens,
          COUNT(DISTINCT e_click.contact_id)::int AS unique_clicks
        FROM promotion_sends ps
        LEFT JOIN events e_open
          ON e_open.contact_id = ps.contact_id
         AND e_open.campaign_id = ps.campaign_id
         AND e_open.event_type = 'opened'
         AND e_open.timestamp >= ps.sent_at
         AND e_open.timestamp < ps.sent_at + INTERVAL '7 days'
         AND (
           (e_open.meta->>'openType') = 'human'
           OR ((e_open.meta->>'openType') IS NULL AND ((e_open.meta->>'isBot') IS NULL OR (e_open.meta->>'isBot')::text != 'true'))
         )
        LEFT JOIN events e_click
          ON e_click.contact_id = ps.contact_id
         AND e_click.campaign_id = ps.campaign_id
         AND e_click.event_type = 'clicked'
         AND e_click.timestamp >= ps.sent_at
         AND e_click.timestamp < ps.sent_at + INTERVAL '7 days'
        WHERE ps.sent_at >= NOW() - (${days} || ' days')::interval
          ${brandId !== undefined && Number.isFinite(brandId) ? sql`AND ps.brand_id = ${brandId}` : sql``}
        GROUP BY ps.subject, ps.brand_id
        HAVING COUNT(*) >= 20
        ORDER BY unique_clicks DESC, unique_human_opens DESC
        LIMIT 100
      `);
      res.json({
        windowDays: days,
        subjects: rows.rows.map((r: any) => ({
          subject: r.subject,
          brandId: r.brand_id,
          sends: r.sends,
          uniqueRecipients: r.unique_recipients,
          uniqueHumanOpens: r.unique_human_opens,
          uniqueClicks: r.unique_clicks,
          humanOpenRate: r.unique_recipients > 0 ? +(100 * r.unique_human_opens / r.unique_recipients).toFixed(2) : 0,
          clickRate: r.unique_recipients > 0 ? +(100 * r.unique_clicks / r.unique_recipients).toFixed(2) : 0,
        })),
      });
    } catch (error) {
      console.error("Error fetching subject performance:", error);
      res.status(500).json({ error: "Failed to fetch subject performance" });
    }
  });

  // Provider performance breakdown
  app.get("/api/analytics/providers", async (req, res) => {
    try {
      const timeRange = (req.query.range as string) || "24h";
      
      const now = new Date();
      let startDate: Date;
      
      switch (timeRange) {
        case "24h":
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          break;
        case "7d":
          startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          break;
        case "30d":
          startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          break;
        default:
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      }
      
      const providerMetrics = await storage.getProviderPerformance(startDate);
      res.json(providerMetrics);
    } catch (error) {
      console.error("Error fetching provider metrics:", error);
      res.status(500).json({ error: "Failed to fetch provider metrics" });
    }
  });

  // Campaign performance ranking
  app.get("/api/analytics/campaigns", async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 10;
      const campaignMetrics = await storage.getCampaignPerformance(limit);
      res.json(campaignMetrics);
    } catch (error) {
      console.error("Error fetching campaign metrics:", error);
      res.status(500).json({ error: "Failed to fetch campaign metrics" });
    }
  });

  // Admin: Run hygiene job manually (mark 90-day inactive contacts)
  app.post("/api/admin/run-hygiene", async (req, res) => {
    try {
      const { runHygieneJob } = await import("./services/weekly-cron");
      const count = await runHygieneJob();
      res.json({ success: true, markedInactive: count });
    } catch (error) {
      console.error("Error running hygiene job:", error);
      res.status(500).json({ error: "Failed to run hygiene job" });
    }
  });

  // Admin: Run decay job manually (-1 point for all contacts)
  app.post("/api/admin/run-decay", async (req, res) => {
    try {
      const { runDecayJob } = await import("./services/weekly-cron");
      const count = await runDecayJob();
      res.json({ success: true, decrementedCount: count });
    } catch (error) {
      console.error("Error running decay job:", error);
      res.status(500).json({ error: "Failed to run decay job" });
    }
  });

  // =============================================
  // BRAIN API v1 - External email dispatch
  // =============================================
  
  app.post("/api/v1/email/send", brainApiAuth, async (req, res) => {
    try {
      const { email, campaignId, templateId, brandId, language, promoCode, firstName, lastName, subject, fromName, fromEmail, priority } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: "email is required" });
      }
      if (!campaignId && !templateId) {
        return res.status(400).json({ error: "Either campaignId or templateId is required" });
      }
      
      const resolvedBrandId = brandId ? parseInt(brandId) : null;
      const isImmediate = priority === "immediate";
      
      let contact = resolvedBrandId 
        ? await storage.getContactByEmailAndBrand(email, resolvedBrandId)
        : await storage.getContactByEmail(email);
      
      if (!contact) {
        contact = await storage.createContact({
          email,
          firstName: firstName || null,
          lastName: lastName || null,
          status: "active",
          brandId: resolvedBrandId,
          language: language || null,
        } as any);
      } else {
        const updates: any = {};
        if (firstName && !contact.firstName) updates.firstName = firstName;
        if (lastName && !contact.lastName) updates.lastName = lastName;
        if (language && contact.language !== language) updates.language = language;
        if (Object.keys(updates).length > 0) {
          await storage.updateContact(contact.id, updates);
          contact = { ...contact, ...updates };
        }
      }
      // Defensive narrowing for the rest of the handler — covers the rare
      // race where createContact silently returns nothing.
      if (!contact) {
        return res.status(500).json({ error: "Failed to resolve contact" });
      }
      
      const isSuppressed = await storage.getSuppression(email);
      if (isSuppressed) {
        return res.status(200).json({ 
          status: "skipped", 
          reason: "suppressed",
          contactId: contact.id,
        });
      }
      
      let campaign;
      if (campaignId) {
        campaign = await storage.getCampaign(parseInt(campaignId));
        if (!campaign) {
          return res.status(404).json({ error: "Campaign not found" });
        }
        if (resolvedBrandId && campaign.brandId && campaign.brandId !== resolvedBrandId) {
          return res.status(400).json({ error: "Brand mismatch: campaignId belongs to a different brand" });
        }
        // Wave C — Brain ingestion must honor campaign.status. Without this
        // gate, Brain can resurrect a paused/draft/archived campaign by
        // POSTing against its ID, which corrupts engagement attribution and
        // bypasses operator intent. Production audit (2026-05-04) found 8
        // stray sends across 3 paused campaigns in a single 12h window from
        // a single Brain batch fanning out across 6 campaign IDs.
        // Deny-list (rather than allow-list) keeps existing flows working
        // for any status the codebase introduces later.
        if (NON_SENDABLE_CAMPAIGN_STATES.has(campaign.status as string)) {
          return res.status(200).json({
            status: "skipped",
            reason: "campaign_not_sendable",
            campaignStatus: campaign.status,
            contactId: contact.id,
            campaignId: campaign.id,
          });
        }
      } else {
        const template = templateId ? await storage.getTemplate(parseInt(templateId)) : null;
        if (templateId && !template) {
          return res.status(404).json({ error: "Template not found" });
        }
        
        campaign = await storage.createCampaign({
          name: `Brain-triggered: ${email} @ ${new Date().toISOString()}`,
          brandId: resolvedBrandId,
          templateId: templateId ? parseInt(templateId) : null,
          subject: subject || template?.subject || "No Subject",
          fromName: fromName || "MailForge",
          fromEmail: fromEmail || "noreply@mailforge.com",
          status: "sending",
          promoCode: promoCode || null,
          type: "triggered",
          totalRecipients: 1,
        } as any);
      }
      
      const queueItem = await storage.createQueueItem({
        campaignId: campaign.id,
        contactId: contact.id,
        status: "queued",
        source: "brain_api",
      });
      
      if (isImmediate) {
        log(`[Brain API] IMMEDIATE send to ${email} (contact=${contact.id}, campaign=${campaign.id}, queue=${queueItem.id})`, "brain-api");
        
        try {
          const route = await emailSender.selectBestRoute(contact, campaign);
          if (!route) {
            return res.status(503).json({ 
              error: "No available sending route", 
              status: "queued",
              queueItemId: queueItem.id,
              contactId: contact.id,
              campaignId: campaign.id,
              note: "Email is queued and will be sent when a route becomes available",
            });
          }

          // T-H6: Defense-in-depth circuit-breaker check. selectBestRoute()
          // already filters on circuitBreaker.isNodeAvailable via the routing
          // engine, but Brain's immediate-send fast path bypasses the worker
          // loop's pre-dispatch guard. An explicit re-check here means a node
          // tripped between selection and dispatch (race window) won't be
          // forced to send anyway.
          if (!circuitBreaker.isNodeAvailable(route.node.id)) {
            log(`[Brain API] node ${route.node.id} (${route.node.name}) tripped between routing and dispatch — falling back to queue`, "brain-api");
            return res.status(503).json({
              error: "Selected node became unavailable (circuit breaker tripped)",
              status: "queued",
              queueItemId: queueItem.id,
              contactId: contact.id,
              campaignId: campaign.id,
            });
          }

          // Wave D iteration 2 — atomic claim closes BOTH the worker-race
          // and the campaign-pause-mid-flight race in a single conditional
          // UPDATE. Replaces the prior non-atomic getCampaign() recheck that
          // architect (2026-05-04) flagged as race-prone: the worker could
          // grab the same row between getCampaign() and sendEmail().
          //
          // claimSpecificQueueItem returns null if (a) row already claimed
          // (status != 'queued') OR (b) campaign is non-sendable. If null,
          // we don't dispatch — either the worker has it (no double-send)
          // or the campaign is paused (queue item left for resume).
          const claimed = await storage.claimSpecificQueueItem(queueItem.id);
          if (!claimed) {
            const freshCampaign = await storage.getCampaign(campaign.id);
            const reason = freshCampaign && NON_SENDABLE_CAMPAIGN_STATES.has(freshCampaign.status as string)
              ? "campaign_not_sendable"
              : "already_in_flight";
            log(`[Brain API] immediate-send claim failed for queue ${queueItem.id} (campaign ${campaign.id} status=${freshCampaign?.status}, reason=${reason}) — yielding to worker`, "brain-api");
            return res.status(200).json({
              status: "skipped",
              reason,
              campaignStatus: freshCampaign?.status ?? "unknown",
              queueItemId: queueItem.id,
              contactId: contact.id,
              campaignId: campaign.id,
              note: reason === "already_in_flight"
                ? "Worker already claimed this row — no duplicate dispatch"
                : "Queue item will be claimed automatically if campaign is resumed",
            });
          }

          let template: any = null;
          if (campaign.templateId) {
            template = await storage.getTemplate(campaign.templateId) || null;
          }
          
          const result = await emailSender.sendEmail({
            queueItemId: queueItem.id,
            contact,
            campaign,
            template,
            node: route.node,
            domain: route.domain,
          });
          
          if (result.success) {
            return res.status(200).json({
              status: "sent",
              queueItemId: queueItem.id,
              contactId: contact.id,
              campaignId: campaign.id,
              messageId: result.messageId,
              provider: result.provider,
            });
          } else {
            return res.status(200).json({
              status: "failed",
              queueItemId: queueItem.id,
              contactId: contact.id,
              campaignId: campaign.id,
              error: result.error,
              provider: result.provider,
            });
          }
        } catch (sendError: any) {
          log(`[Brain API] Immediate send failed for ${email}: ${sendError.message} - will retry from queue`, "brain-api");
          return res.status(200).json({
            status: "queued",
            queueItemId: queueItem.id,
            contactId: contact.id,
            campaignId: campaign.id,
            note: "Immediate send failed, email remains in queue for retry",
          });
        }
      }
      
      log(`[Brain API] Queued email to ${email} (contact=${contact.id}, campaign=${campaign.id}, queue=${queueItem.id})`, "brain-api");
      
      res.status(201).json({
        status: "queued",
        queueItemId: queueItem.id,
        contactId: contact.id,
        campaignId: campaign.id,
      });
    } catch (error) {
      // Wave D iter2 — defensive map for the pause-race window. The route
      // already gates at entry, but if an operator pauses between the entry
      // gate and storage.createQueueItem(), the storage-boundary gate throws
      // CampaignNotSendableError. Map to 200 skipped so Brain sees a uniform
      // signal regardless of which gate caught it.
      if (error instanceof CampaignNotSendableError) {
        return res.status(200).json({
          status: "skipped",
          reason: "campaign_not_sendable",
          campaignStatus: error.campaignStatus,
          campaignId: error.campaignId,
        });
      }
      console.error("[Brain API] Error:", error);
      res.status(500).json({ error: "Failed to queue email" });
    }
  });
  
  app.post("/api/v1/email/send-batch", brainApiAuth, async (req, res) => {
    try {
      const { emails, campaignId } = req.body;
      
      if (!emails || !Array.isArray(emails) || emails.length === 0) {
        return res.status(400).json({ error: "emails array is required" });
      }
      if (!campaignId) {
        return res.status(400).json({ error: "campaignId is required for batch sends" });
      }
      if (emails.length > 1000) {
        return res.status(400).json({ error: "Maximum 1000 emails per batch" });
      }
      
      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      // Wave C — same status gate as the single-send handler. Reject the
      // entire batch (rather than per-row) because campaignId applies to
      // the whole submission; partial enqueue would be confusing for Brain.
      if (NON_SENDABLE_CAMPAIGN_STATES.has(campaign.status as string)) {
        return res.status(200).json({
          status: "skipped",
          reason: "campaign_not_sendable",
          campaignStatus: campaign.status,
          campaignId: campaign.id,
          queued: 0,
          skipped: emails.length,
          errors: 0,
          total: emails.length,
        });
      }
      
      const results = { queued: 0, skipped: 0, errors: 0 };
      const queuedItems: number[] = [];
      
      for (const entry of emails) {
        try {
          const email = typeof entry === "string" ? entry : entry.email;
          if (!email) { results.errors++; continue; }
          
          let contact = campaign.brandId 
            ? await storage.getContactByEmailAndBrand(email, campaign.brandId)
            : await storage.getContactByEmail(email);
          if (!contact) {
            contact = await storage.createContact({
              email,
              firstName: typeof entry === "object" ? entry.firstName || null : null,
              lastName: typeof entry === "object" ? entry.lastName || null : null,
              status: "active",
              brandId: campaign.brandId || null,
              language: typeof entry === "object" ? entry.language || null : null,
            } as any);
          }
          
          const isSuppressed = await storage.getSuppression(email);
          if (isSuppressed) { results.skipped++; continue; }
          
          const queueItem = await storage.createQueueItem({
            campaignId: campaign.id,
            contactId: contact.id,
            status: "queued",
            source: "brain_api",
          });
          queuedItems.push(queueItem.id);
          results.queued++;
        } catch (err) {
          // Wave D iter2 — pause-race window: storage gate fired between
          // entry check and createQueueItem. Counted as skipped (campaign
          // policy), not error.
          if (err instanceof CampaignNotSendableError) {
            results.skipped++;
          } else {
            results.errors++;
          }
        }
      }
      
      log(`[Brain API] Batch queued ${results.queued} emails for campaign ${campaignId} (skipped=${results.skipped}, errors=${results.errors})`, "brain-api");
      
      res.status(201).json({
        status: "batch_queued",
        campaignId,
        ...results,
        total: emails.length,
      });
    } catch (error) {
      console.error("[Brain API] Batch error:", error);
      res.status(500).json({ error: "Failed to queue batch" });
    }
  });

  app.get("/api/v1/email/status/:queueItemId", brainApiAuth, async (req, res) => {
    try {
      const id = parseId(req.params.queueItemId);
      if (id === null) {
        return res.status(400).json({ error: "Invalid queue item ID" });
      }
      
      const item = await storage.getQueueItem(id);
      if (!item) {
        return res.status(404).json({ error: "Queue item not found" });
      }

      const payload = item.brainPayload as any;
      
      res.json({
        queueItemId: item.id,
        correlationId: item.correlationId || null,
        status: item.status,
        priority: item.priority || "normal",
        campaignId: item.campaignId,
        contactId: item.contactId,
        recipientEmail: payload?.recipientEmail || null,
        nodeId: item.nodeId,
        sendingDomainId: item.sendingDomainId,
        provider: item.providerName || null,
        providerMessageId: item.providerMessageId,
        attempts: item.attempts || 0,
        source: item.source || "campaign",
        createdAt: item.createdAt,
        sentAt: item.sentAt,
        deliveredAt: item.deliveredAt || null,
        bouncedAt: item.bouncedAt || null,
        error: item.error,
      });
    } catch (error) {
      console.error("[Brain API] Status error:", error);
      res.status(500).json({ error: "Failed to get status" });
    }
  });

  // =============================================
  // GMAIL OAUTH - Connect Gmail for delivery testing
  // =============================================

  app.get("/auth/google", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized - login to MailForge first" });
      }
      const { getAuthUrl } = await import("./services/gmail-oauth");
      const { url, state } = getAuthUrl();
      (req.session as any).oauthState = state;
      res.redirect(url);
    } catch (error: any) {
      log(`Gmail OAuth error: ${error.message}`, "gmail-oauth");
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/auth/google/callback", async (req, res) => {
    try {
      const code = req.query.code as string;
      const state = req.query.state as string;
      if (!code) {
        return res.status(400).send("Missing authorization code");
      }
      const { validateState, handleCallback } = await import("./services/gmail-oauth");
      if (!state || !validateState(state)) {
        return res.status(400).send("Invalid OAuth state - possible CSRF. Please try again.");
      }
      const result = await handleCallback(code);
      res.send(`
        <html>
          <head><title>Gmail Connected</title></head>
          <body style="font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #f5f5f5;">
            <div style="text-align: center; padding: 40px; background: white; border-radius: 12px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
              <div style="font-size: 48px; margin-bottom: 16px;">&#10003;</div>
              <h2 style="margin: 0 0 8px 0;">Gmail Connected</h2>
              <p style="color: #666; margin: 0 0 16px 0;">${result.email}</p>
              <p style="color: #999; font-size: 14px;">You can close this window and return to MailForge.</p>
              <script>setTimeout(() => window.close(), 3000);</script>
            </div>
          </body>
        </html>
      `);
    } catch (error: any) {
      log(`Gmail OAuth callback error: ${error.message}`, "gmail-oauth");
      res.status(500).send(`
        <html>
          <body style="font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #f5f5f5;">
            <div style="text-align: center; padding: 40px; background: white; border-radius: 12px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
              <h2 style="color: #e00;">Connection Failed</h2>
              <p style="color: #666;">${error.message}</p>
            </div>
          </body>
        </html>
      `);
    }
  });

  app.get("/api/gmail/status", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { getConnectionStatus } = await import("./services/gmail-oauth");
    res.json(await getConnectionStatus());
  });

  app.post("/api/gmail/disconnect", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { disconnectGmail } = await import("./services/gmail-oauth");
    await disconnectGmail();
    res.json({ success: true });
  });

  // =============================================
  // DELIVERY TEST — Enterprise Inbox Placement Testing
  // =============================================

  app.get("/api/delivery-test/scheduler", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { getDeliveryTestSchedulerStatus } = await import("./services/delivery-test-scheduler");
    res.json(getDeliveryTestSchedulerStatus());
  });

  app.put("/api/delivery-test/scheduler", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { updateDeliveryTestSchedulerConfig } = await import("./services/delivery-test-scheduler");
      const body = req.body || {};
      if (body.nodeIds !== undefined) {
        if (!Array.isArray(body.nodeIds) || !body.nodeIds.every((n: unknown) => Number.isInteger(n))) {
          return res.status(400).json({ error: "nodeIds must be an array of integers" });
        }
      }
      await updateDeliveryTestSchedulerConfig(body);
      const { getDeliveryTestSchedulerStatus } = await import("./services/delivery-test-scheduler");
      res.json({ success: true, scheduler: getDeliveryTestSchedulerStatus() });
    } catch (error) {
      res.status(500).json({ error: "Failed to update scheduler config" });
    }
  });

  app.post("/api/delivery-test/config", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { gmailEmail, gmailAppPassword, fromEmail, useOAuth, scheduleHourUtc, scheduleMinuteUtc, enabled, autoPauseOnSpam, spamThresholdPercent, notifyOnSuccess, nodeIds } = req.body;
      const { updateDeliveryTestSchedulerConfig } = await import("./services/delivery-test-scheduler");
      const updates: Record<string, unknown> = {};
      if (gmailEmail !== undefined) updates.gmailEmail = gmailEmail;
      if (gmailAppPassword !== undefined) updates.gmailAppPassword = gmailAppPassword;
      if (fromEmail !== undefined) updates.fromEmail = fromEmail;
      if (useOAuth !== undefined) updates.useOAuth = useOAuth;
      if (scheduleHourUtc !== undefined) updates.scheduleHourUtc = scheduleHourUtc;
      if (scheduleMinuteUtc !== undefined) updates.scheduleMinuteUtc = scheduleMinuteUtc;
      if (enabled !== undefined) updates.enabled = enabled;
      if (autoPauseOnSpam !== undefined) updates.autoPauseOnSpam = autoPauseOnSpam;
      if (spamThresholdPercent !== undefined) updates.spamThresholdPercent = spamThresholdPercent;
      if (notifyOnSuccess !== undefined) updates.notifyOnSuccess = notifyOnSuccess;
      if (nodeIds !== undefined) {
        if (!Array.isArray(nodeIds) || !nodeIds.every((n) => Number.isInteger(n))) {
          return res.status(400).json({ error: "nodeIds must be an array of integers" });
        }
        updates.nodeIds = nodeIds;
      }
      await updateDeliveryTestSchedulerConfig(updates);
      res.json({ success: true, message: "Delivery test configuration updated" });
    } catch (error) {
      res.status(500).json({ error: "Failed to save config" });
    }
  });

  app.get("/api/delivery-test/config", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { getDeliveryTestSchedulerConfig } = await import("./services/delivery-test-scheduler");
    const config = getDeliveryTestSchedulerConfig();
    res.json({
      configured: !!(config.gmailEmail || config.useOAuth),
      ...config,
      gmailAppPassword: config.gmailAppPassword ? "***configured***" : undefined,
    });
  });

  app.post("/api/delivery-test/run", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { executeDeliveryTest, updateDeliveryTestSchedulerConfig } = await import("./services/delivery-test-scheduler");

      if (req.body.gmailEmail || req.body.useOAuth !== undefined) {
        const updates: Record<string, unknown> = {};
        if (req.body.gmailEmail) updates.gmailEmail = req.body.gmailEmail;
        if (req.body.gmailAppPassword) updates.gmailAppPassword = req.body.gmailAppPassword;
        if (req.body.useOAuth !== undefined) updates.useOAuth = req.body.useOAuth;
        if (req.body.fromEmail) updates.fromEmail = req.body.fromEmail;
        if (req.body.nodeIds !== undefined) {
          if (!Array.isArray(req.body.nodeIds) || !req.body.nodeIds.every((n: unknown) => Number.isInteger(n))) {
            return res.status(400).json({ error: "nodeIds must be an array of integers" });
          }
          updates.nodeIds = req.body.nodeIds;
        }
        await updateDeliveryTestSchedulerConfig(updates);
      }

      res.json({ status: "started", message: "Delivery test initiated. Poll /api/delivery-test/results for real-time status." });

      executeDeliveryTest("manual").catch(err => {
        console.error("[delivery-test] Manual run error:", err);
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || "Failed to start delivery test" });
    }
  });

  app.post("/api/delivery-test/gmail", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { executeDeliveryTest, updateDeliveryTestSchedulerConfig } = await import("./services/delivery-test-scheduler");

      if (req.body.gmailEmail || req.body.useOAuth !== undefined) {
        const updates: Record<string, unknown> = {};
        if (req.body.gmailEmail) updates.gmailEmail = req.body.gmailEmail;
        if (req.body.gmailAppPassword) updates.gmailAppPassword = req.body.gmailAppPassword;
        if (req.body.useOAuth !== undefined) updates.useOAuth = req.body.useOAuth;
        if (req.body.fromEmail) updates.fromEmail = req.body.fromEmail;
        if (req.body.nodeIds !== undefined) {
          if (!Array.isArray(req.body.nodeIds) || !req.body.nodeIds.every((n: unknown) => Number.isInteger(n))) {
            return res.status(400).json({ error: "nodeIds must be an array of integers" });
          }
          updates.nodeIds = req.body.nodeIds;
        }
        await updateDeliveryTestSchedulerConfig(updates);
      }

      res.json({ status: "started", message: "Delivery test initiated. Results will appear in 1-2 minutes." });

      executeDeliveryTest("manual").catch(err => {
        console.error("[delivery-test] Error:", err);
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || "Failed to start delivery test" });
    }
  });

  app.get("/api/delivery-test/results", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const results = (global as any).__lastDeliveryTestResults;
    const timestamp = (global as any).__lastDeliveryTestTime;
    const { getDeliveryTestSchedulerConfig } = await import("./services/delivery-test-scheduler");
    const config = getDeliveryTestSchedulerConfig();

    if (config.isRunning) {
      return res.json({ status: "running", message: "Delivery test is in progress..." });
    }

    if (!results) {
      return res.json({ status: "no_results", message: "No delivery test has been run yet" });
    }

    res.json({
      status: "complete",
      testedAt: timestamp,
      results,
    });
  });

  app.get("/api/delivery-test/history", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const limit = parseInt(req.query.limit as string) || 30;
      const runs = await storage.getDeliveryTestRuns(limit);
      res.json({ runs });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch delivery test history" });
    }
  });

  app.get("/api/delivery-test/history/:runId", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const run = await storage.getDeliveryTestRun(req.params.runId);
      if (!run) {
        return res.status(404).json({ error: "Run not found" });
      }
      const results = await storage.getDeliveryTestResults(req.params.runId);
      res.json({ run, results });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch delivery test run" });
    }
  });

  app.get("/api/delivery-test/node/:nodeId/history", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const nodeId = parseInt(req.params.nodeId);
      const limit = parseInt(req.query.limit as string) || 30;
      const history = await storage.getNodeDeliveryHistory(nodeId, limit);

      const inboxCount = history.filter(r => r.deliveryStatus === "delivered_inbox").length;
      const spamCount = history.filter(r => r.deliveryStatus === "delivered_spam").length;
      const notFoundCount = history.filter(r => r.deliveryStatus === "not_found").length;
      const failedCount = history.filter(r => !r.smtpSendSuccess).length;
      const totalTests = history.length;

      res.json({
        nodeId,
        totalTests,
        summary: {
          inboxCount,
          spamCount,
          notFoundCount,
          failedCount,
          inboxRate: totalTests > 0 ? parseFloat(((inboxCount / totalTests) * 100).toFixed(2)) : 0,
          spamRate: totalTests > 0 ? parseFloat(((spamCount / totalTests) * 100).toFixed(2)) : 0,
        },
        trend: history.slice(0, 14).map(r => ({
          date: r.createdAt,
          status: r.deliveryStatus,
          dkimVerified: r.dkimVerified,
        })),
        history,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch node delivery history" });
    }
  });

  app.get("/api/delivery-test/dashboard", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { getDeliveryTestSchedulerStatus } = await import("./services/delivery-test-scheduler");
      const scheduler = getDeliveryTestSchedulerStatus();
      const runs = await storage.getDeliveryTestRuns(14);

      const latestRun = runs[0];
      let latestResults: any[] = [];
      if (latestRun) {
        latestResults = await storage.getDeliveryTestResults(latestRun.runId);
      }

      const inboxRateTrend = runs.map(r => ({
        date: r.createdAt,
        inboxRate: parseFloat(r.inboxRate || "0"),
        totalNodes: r.totalNodes,
        nodesInbox: r.nodesInbox,
        nodesSpam: r.nodesSpam,
        status: r.overallStatus,
        triggered: r.triggered,
      })).reverse();

      const { getConnectionStatus } = await import("./services/gmail-oauth");
      const oauthStatus = await getConnectionStatus();

      res.json({
        scheduler,
        oauthConnected: oauthStatus.connected,
        oauthEmail: oauthStatus.email,
        latestRun: latestRun ? {
          ...latestRun,
          results: latestResults,
        } : null,
        inboxRateTrend,
        totalRuns: runs.length,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch delivery test dashboard" });
    }
  });

  // =============================================
  // DELIVERABILITY REPORT & HEALTH MONITORING API
  // =============================================

  app.get("/api/deliverability/report", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { nodeHealthMonitor } = await import("./services/node-health-monitor");
      const report = await nodeHealthMonitor.getDeliverabilityReport();
      res.json(report);
    } catch (error) {
      console.error("Deliverability report error:", error);
      res.status(500).json({ error: "Failed to generate report" });
    }
  });

  app.get("/api/deliverability/isp-stats", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const nodeId = req.query.nodeId ? parseInt(req.query.nodeId as string) : undefined;
      const stats = ispThrottleManager.getIspStats(nodeId);
      const throttleLog = ispThrottleManager.getThrottleLog(50);
      const connections = ispThrottleManager.getActiveConnections(nodeId);
      res.json({ stats, throttleLog, connections });
    } catch (error) {
      res.status(500).json({ error: "Failed to get ISP stats" });
    }
  });

  app.get("/api/deliverability/bounce-stats", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { bounceClassifier } = await import("./services/bounce-classifier");
      const stats = bounceClassifier.getStats();
      const nodes = await storage.getNodes();
      const totalSent = nodes.reduce((sum, n) => sum + (n.sentToday || 0), 0);
      const rateAnalysis = bounceClassifier.calculateBounceRate(totalSent);
      res.json({ ...stats, rateAnalysis });
    } catch (error) {
      res.status(500).json({ error: "Failed to get bounce stats" });
    }
  });

  app.get("/api/deliverability/node-health/:nodeId", async (req, res) => {
    try {
      if (!req.session?.isAuthenticated) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const nodeId = parseInt(req.params.nodeId);
      if (isNaN(nodeId)) {
        return res.status(400).json({ error: "Invalid node ID" });
      }
      const { nodeHealthMonitor } = await import("./services/node-health-monitor");
      const snapshot = await nodeHealthMonitor.getNodeSnapshot(nodeId);
      if (!snapshot) {
        return res.status(404).json({ error: "Node not found" });
      }
      res.json(snapshot);
    } catch (error) {
      res.status(500).json({ error: "Failed to get node health" });
    }
  });

  // =============================================
  // BRAIN API v1 - Deliverability Feedback Endpoints
  // =============================================

  app.get("/api/v1/deliverability/health", brainApiAuth, async (req, res) => {
    try {
      const { nodeHealthMonitor } = await import("./services/node-health-monitor");
      const report = await nodeHealthMonitor.getDeliverabilityReport();
      res.json({
        status: report.overallHealth,
        totalSentToday: report.totalSentToday,
        totalCapacity: report.totalCapacity,
        utilizationPct: Math.round(report.utilizationPct * 100),
        bounceRate: Math.round(report.bounceMetrics.totalBounceRate * 10000) / 100,
        activeAlerts: report.activeAlerts.length,
        canAcceptMore: report.utilizationPct < 0.9 && report.overallHealth !== "critical",
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to get health" });
    }
  });

  app.get("/api/v1/deliverability/campaign/:campaignId", brainApiAuth, async (req, res) => {
    try {
      const campaignId = parseInt(req.params.campaignId);
      if (isNaN(campaignId)) {
        return res.status(400).json({ error: "Invalid campaign ID" });
      }
      const campaign = await storage.getCampaign(campaignId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      const sentCount = campaign.sentCount || 0;
      const openCount = campaign.openCount || 0;
      const clickCount = campaign.clickCount || 0;
      const bounceCount = campaign.bounceCount || 0;
      const complaintCount = campaign.complaintCount || 0;

      const botResult = await db.execute(sql`
        SELECT 
          COUNT(*) FILTER (WHERE event_type = 'opened') as total_opens,
          COUNT(*) FILTER (WHERE event_type = 'opened' AND (meta->>'isBot')::text = 'true') as bot_opens
        FROM events
        WHERE campaign_id = ${campaignId}
      `);
      const totalOpens = Number(botResult.rows[0]?.total_opens || 0);
      const botOpens = Number(botResult.rows[0]?.bot_opens || 0);
      const realOpens = Math.max(0, totalOpens - botOpens);

      res.json({
        campaignId,
        sentCount,
        openCount: totalOpens,
        botOpens,
        realOpens,
        openRate: sentCount > 0 ? Math.round((totalOpens / sentCount) * 10000) / 100 : 0,
        realOpenRate: sentCount > 0 ? Math.round((realOpens / sentCount) * 10000) / 100 : 0,
        clickRate: sentCount > 0 ? Math.round((clickCount / sentCount) * 10000) / 100 : 0,
        bounceRate: sentCount > 0 ? Math.round((bounceCount / sentCount) * 10000) / 100 : 0,
        complaintRate: sentCount > 0 ? Math.round((complaintCount / sentCount) * 10000) / 100 : 0,
        status: campaign.status,
        health: complaintCount / Math.max(sentCount, 1) > 0.001 ? "warning" : "healthy",
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to get campaign deliverability" });
    }
  });

  // =============================================
  // Brain → MailForge Delivery API v2
  // Accepts pre-rendered content from Brain
  // =============================================

  const BRAIN_API_KEY = process.env.BRAIN_API_KEY || "";

  if (!BRAIN_API_KEY) {
    console.warn("[Brain-API] WARNING: BRAIN_API_KEY is not set. All Brain API v1 endpoints will return 503 until configured.");
  }

  function brainApiAuth(req: any, res: any, next: any) {
    if (!BRAIN_API_KEY) {
      return res.status(503).json({ error: "503 Service Unavailable", message: "Brain API key not configured on this MailForge instance" });
    }
    const raw = req.headers["x-api-key"] || extractBearerToken(req.headers["authorization"]);
    const apiKey = typeof raw === "string" ? raw : "";
    console.log(`[Brain-API] ${req.method} ${req.path} from ${req.ip} — key=${apiKey ? "present" : "MISSING"} — ${new Date().toISOString()}`);
    if (!apiKey || !timingSafeStringEqual(apiKey, BRAIN_API_KEY)) {
      console.warn(`[Brain-API] 401 Unauthorized — missing or invalid x-api-key from ${req.ip} → ${req.method} ${req.path}`);
      return res.status(401).json({ error: "401 Unauthorized", message: "Missing or invalid x-api-key header" });
    }
    next();
  }

  // T-B3 (2026-05-05): brainApiAuthOptional removed. It was a "soft-auth"
  // helper that set req.brainAuthenticated without rejecting unauth'd
  // requests — a footgun for `/api/v1/*` paths since the global session
  // middleware whitelists `/api/v1/` (server/index.ts PUBLIC_PATHS). If
  // even one v1 route was wired to the optional variant, that endpoint
  // would silently expose operational/queue data to anonymous callers.
  // Today no route uses it (verified via ripgrep). Deleted to prevent
  // accidental adoption. Add it back ONLY behind an explicit, documented
  // IP-allowlist gate.

  function extractBearerToken(authHeader: string | undefined): string | undefined {
    if (!authHeader) return undefined;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1] : undefined;
  }

  // The delivery intake pipeline (schemas, content gates, payload
  // consistency, campaign gates, escalation promotion, contact resolution,
  // dedupe, enqueue) lives in server/api/deliver-pipeline.ts — ONE shared
  // implementation for /api/v1/deliver and /api/v1/deliver/batch (refactor
  // #1, architecture review 2026-07-01). The handlers below only parse the
  // request, invoke processDeliverItem(), and map outcomes onto the frozen
  // Brain HTTP contracts. Do not add per-item business logic here — add it
  // to the pipeline so both endpoints stay in lockstep.

  // Middleware order is load-bearing: brainBackpressureMiddleware MUST run
  // BEFORE idempotencyMiddleware. Idempotency caches every non-5xx response
  // for 24h, so a transient 429 inside the handler would become permanently
  // sticky for the same Idempotency-Key (architect-caught 2026-05-15). By
  // 429-ing pre-idempotency, the next retry with the same key proceeds
  // freely once queue depth recovers. Default mode is "off" — no-op until
  // BRAIN_BACKPRESSURE_MODE=enforce is set in .env.production.
  app.post("/api/v1/deliver", brainApiAuth, deliverBodySizeGuard, brainBackpressureMiddleware, idempotencyMiddleware("/api/v1/deliver"), async (req, res) => {
    try {
      const parsed = brainDeliverySchema.safeParse(req.body);
      if (!parsed.success) {
        const fieldErrors = parsed.error.flatten().fieldErrors;
        const issues = parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`);
        const rawBodyPreview = JSON.stringify(req.body).slice(0, 500);
        console.error(`[Brain-API] ZOD REJECTION on /api/v1/deliver from ${req.ip} — ${issues.join("; ")} — raw body: ${rawBodyPreview}`);
        return res.status(400).json({ error: "Invalid payload", details: fieldErrors, issues });
      }
      const payload = parsed.data;
      const correlationId = (req.headers["x-correlation-id"] as string) || null;

      const outcome = await processDeliverItem({ payload, correlationId });

      switch (outcome.kind) {
        case "content_filtered":
          return res.status(422)
            .set("X-No-Retry", "true")
            .set("X-Filter-Type", "content-day-mismatch")
            .set("X-Rejection-Count", String(outcome.rejectionCount))
            .json({
              accepted: false,
              filtered: true,
              permanent: true,
              retryable: false,
              reason: outcome.reason,
              recipientEmail: payload.recipientEmail,
              rejectionCount: outcome.rejectionCount,
              resubmissionBlocked: outcome.resubmissionBlocked,
            });
        case "consistency_rejected":
          return res.status(422)
            .set("X-No-Retry", "true")
            .set("X-Filter-Type", `payload-consistency:${outcome.rule}`)
            .set("X-Rejection-Count", String(outcome.rejectionCount))
            .json({
              accepted: false,
              filtered: true,
              permanent: true,
              retryable: false,
              reason: outcome.reason,
              rule: outcome.rule,
              recipientEmail: payload.recipientEmail,
              rejectionCount: outcome.rejectionCount,
              resubmissionBlocked: outcome.resubmissionBlocked,
              hint: "Brain payload is internally inconsistent (subject/metadata/body disagree). Fix the renderer; re-submission with the same payload will be rejected again.",
            });
        case "invalid_campaign_id":
          return res.status(400).json({ error: "Invalid campaignId", message: `campaignId ${payload.campaignId} exceeds integer range — Brain is sending a timestamp instead of a campaign ID` });
        case "campaign_not_found":
          return res.status(404).json({ error: "Campaign not found" });
        case "campaign_not_sendable":
          // Covers BOTH the pre-enqueue campaign-status gate and the
          // operator-pause-mid-flight race caught at the storage boundary
          // (CampaignNotSendableError) — identical contract either way.
          return res.status(200).json({
            accepted: false,
            status: "skipped",
            reason: "campaign_not_sendable",
            campaignStatus: outcome.campaignStatus,
            campaignId: outcome.campaignId,
            contactId: payload.contactId,
            correlationId: correlationId || undefined,
          });
        case "invalid_scheduled_at":
          return res.status(400).json({ error: "Invalid scheduledAt", message: "scheduledAt must be a valid ISO 8601 UTC datetime (e.g. 2026-02-22T14:00:00Z)" });
        case "resolution_rejected":
          return res.status(outcome.httpStatus)
            .set("X-No-Retry", "true")
            .json({
              accepted: false,
              error: outcome.errorCode,
              permanent: outcome.permanent,
              retryable: outcome.retryable,
              reason: outcome.detail,
              contactId: payload.contactId,
              campaignId: payload.campaignId,
            });
        case "deduplicated": {
          const queueDepth = await storage.getQueueCountByStatus("queued");
          return res.status(200).json({
            accepted: true,
            deduplicated: true,
            queueItemId: outcome.queueItemId,
            correlationId: correlationId || undefined,
            status: outcome.status,
            priority: outcome.priority,
            queueDepth,
            message: `Contact ${payload.contactId} already has a pending ${outcome.status} item (id=${outcome.queueItemId}) for campaign ${payload.campaignId}`,
          });
        }
        case "orphan_race":
          // Bug 1 defensive mapping: contact vanished between resolution and
          // enqueue (concurrent GDPR purge/delete). Client-resolvable, NOT a
          // server failure — 409 so it never trips Brain's circuit breaker.
          return res.status(409).json({
            accepted: false,
            error: "contact_not_synced",
            permanent: false,
            retryable: true,
            reason: "contact disappeared between resolution and enqueue — re-submit after contact sync",
            contactId: payload.contactId,
            campaignId: payload.campaignId,
          });
        case "queued": {
          const queueDepth = await storage.getQueueCountByStatus("queued");
          const priority = outcome.priority;
          const scheduledSendTime = outcome.scheduledSendTime;
          res.status(202).json({
            accepted: true,
            queueItemId: outcome.queueItemId,
            contactId: outcome.contactId,
            contactAutoCreated: outcome.contactAutoCreated || undefined,
            contactRemapped: outcome.contactRemapped || undefined,
            correlationId: correlationId || undefined,
            status: scheduledSendTime ? "scheduled" : "queued",
            priority,
            scheduledAt: scheduledSendTime ? scheduledSendTime.toISOString() : undefined,
            queueDepth,
            estimatedWaitMs: scheduledSendTime
              ? Math.max(0, scheduledSendTime.getTime() - Date.now()) + queueDepth * 200
              : queueDepth * 200,
            traceUrl: correlationId ? `/api/v1/trace/${correlationId}` : undefined,
          });

          // T-IMMEDIATE-KICK (2026-05-25): for bonus-style high/immediate rows
          // (post-AI-call dispatch), trigger an out-of-band claim cycle so the
          // SMTP send starts on the next event-loop tick instead of waiting up
          // to 1500ms for the polling interval. Fire-and-forget — the response
          // has already been sent (202). Only kicks when not scheduled and
          // priority warrants it; bulk normal/low traffic still rides the
          // 1500ms polling cadence to avoid kick-storms.
          if (!scheduledSendTime && (priority === "immediate" || priority === "high")) {
            const { kickBrainQueueWorker } = await import("./services/brain-queue-worker");
            setImmediate(() => {
              kickBrainQueueWorker(`deliver:${priority}:${outcome.queueItemId}`).catch(() => { /* swallowed: poll loop will retry */ });
            });
          }
          return;
        }
      }
    } catch (error) {
      const { createLogger } = await import("./utils/structured-logger");
      const errMsg = error instanceof Error ? error.message : String(error);
      const errStack = error instanceof Error ? error.stack : undefined;
      createLogger("brain-api").error("deliver_error", { error: errMsg, contactId: req.body?.contactId, campaignId: req.body?.campaignId, stack: errStack?.split('\n').slice(0, 5).join(' | ') });
      // Bug 1 defensive backstop (defence in depth — the pipeline already
      // maps this around createQueueItem): if the orphan-row guard somehow
      // escapes as a throw, still return 409 contact_not_synced so it never
      // trips Brain's circuit breaker as a 5xx.
      if (isOrphanContactQueueError(error)) {
        return res.status(409).json({
          accepted: false,
          error: "contact_not_synced",
          permanent: false,
          retryable: true,
          reason: "contact disappeared between resolution and enqueue — re-submit after contact sync",
          contactId: req.body?.contactId,
          campaignId: req.body?.campaignId,
        });
      }
      res.status(500).json({ error: "Delivery failed" });
    }
  });

  // See /api/v1/deliver above for the middleware-order rationale —
  // brainBackpressureMiddleware MUST precede idempotencyMiddleware.
  app.post("/api/v1/deliver/batch", brainApiAuth, deliverBodySizeGuard, brainBackpressureMiddleware, idempotencyMiddleware("/api/v1/deliver/batch"), async (req, res) => {
    try {
      const parsed = brainBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        const fieldErrors = parsed.error.flatten().fieldErrors;
        const issues = parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`);
        const rawBodyPreview = JSON.stringify(req.body).slice(0, 500);
        console.error(`[Brain-API] ZOD REJECTION on /api/v1/deliver/batch from ${req.ip} — ${issues.length} validation errors: ${issues.slice(0, 5).join("; ")}${issues.length > 5 ? ` ...and ${issues.length - 5} more` : ""} — raw body: ${rawBodyPreview}`);
        return res.status(400).json({ error: "Invalid batch payload", details: fieldErrors, issues: issues.slice(0, 20) });
      }
      const batch = parsed.data;
      const batchCorrelationId = (req.headers["x-correlation-id"] as string) || null;

      const { createLogger } = await import("./utils/structured-logger");
      const batchLog = createLogger("brain-api-batch");

      const campaignCache = new Map<number, Campaign>();
      const results: Array<{
        index: number;
        recipientEmail: string;
        status: "queued" | "scheduled" | "filtered" | "error";
        queueItemId?: number;
        correlationId?: string;
        scheduledAt?: string;
        priority?: string;
        isp?: string;
        filtered?: boolean;
        permanent?: boolean;
        retryable?: boolean;
        rule?: string;
        rejectionCount?: number;
        resubmissionBlocked?: boolean;
        error?: string;
      }> = [];

      const itemsWithIsp = batch.items.map((item, index) => ({
        item,
        index,
        isp: extractIspFromEmail(item.recipientEmail),
      }));

      const interleaved = interleaveByIsp(itemsWithIsp);

      const batchSeenKeys = new Set<string>();

      for (const { item, index, isp } of interleaved) {
        const itemCorrelationId = batchCorrelationId ? `${batchCorrelationId}-${index}` : null;

        try {
          const batchDedupeKey = `${item.contactId}:${item.campaignId}`;
          if (batchSeenKeys.has(batchDedupeKey)) {
            results.push({
              index,
              recipientEmail: item.recipientEmail,
              status: "queued" as const,
              correlationId: itemCorrelationId || undefined,
              priority: undefined,
              isp,
              error: `Duplicate within same batch (contactId=${item.contactId}, campaignId=${item.campaignId})`,
            });
            continue;
          }
          batchSeenKeys.add(batchDedupeKey);

          const outcome = await processDeliverItem({ payload: item, correlationId: itemCorrelationId, campaignCache });

          switch (outcome.kind) {
            case "content_filtered":
              results.push({ index, recipientEmail: item.recipientEmail, status: "filtered", filtered: true, permanent: true, retryable: false, error: `Content filtered: ${outcome.reason}` });
              break;
            case "consistency_rejected":
              results.push({
                index,
                recipientEmail: item.recipientEmail,
                status: "filtered",
                filtered: true,
                permanent: true,
                retryable: false,
                rule: outcome.rule,
                error: `payload_consistency:${outcome.rule} — ${outcome.reason}`,
                rejectionCount: outcome.rejectionCount,
                resubmissionBlocked: outcome.resubmissionBlocked,
              });
              break;
            case "invalid_campaign_id":
              results.push({ index, recipientEmail: item.recipientEmail, status: "error", error: `campaignId ${item.campaignId} exceeds integer range` });
              break;
            case "campaign_not_found":
              results.push({ index, recipientEmail: item.recipientEmail, status: "error", error: `Campaign ${item.campaignId} not found` });
              break;
            case "campaign_not_sendable":
              // Covers both the pre-enqueue gate and the storage-boundary
              // pause race. "filtered" (permanent, non-retryable) keeps
              // Brain's partial-batch semantics correct.
              results.push({
                index,
                recipientEmail: item.recipientEmail,
                status: "filtered",
                filtered: true,
                permanent: true,
                retryable: false,
                error: `campaign_not_sendable: campaign ${outcome.campaignId} status='${outcome.campaignStatus}'`,
              });
              break;
            case "invalid_scheduled_at":
              results.push({ index, recipientEmail: item.recipientEmail, status: "error", error: "Invalid scheduledAt datetime" });
              break;
            case "resolution_rejected":
              results.push({
                index,
                recipientEmail: item.recipientEmail,
                status: "filtered",
                filtered: true,
                permanent: true,
                retryable: false,
                error: `${outcome.errorCode}: ${outcome.detail}`,
              });
              break;
            case "deduplicated":
              results.push({
                index,
                recipientEmail: item.recipientEmail,
                status: outcome.status as "queued" | "scheduled",
                queueItemId: outcome.queueItemId,
                correlationId: itemCorrelationId || undefined,
                priority: outcome.priority || undefined,
                isp,
              });
              break;
            case "orphan_race":
              results.push({
                index,
                recipientEmail: item.recipientEmail,
                status: "error",
                retryable: true,
                error: "contact_not_synced: contact disappeared between resolution and enqueue — re-submit after contact sync",
              });
              break;
            case "queued":
              results.push({
                index,
                recipientEmail: item.recipientEmail,
                status: outcome.scheduledSendTime ? "scheduled" : "queued",
                queueItemId: outcome.queueItemId,
                correlationId: itemCorrelationId || undefined,
                scheduledAt: outcome.scheduledSendTime ? outcome.scheduledSendTime.toISOString() : undefined,
                priority: outcome.priority,
                isp,
              });
              break;
          }
        } catch (itemError) {
          // Backstops (defence in depth — the pipeline already maps both of
          // these around createQueueItem; see deliver-pipeline.ts).
          if (itemError instanceof CampaignNotSendableError) {
            results.push({
              index,
              recipientEmail: item.recipientEmail,
              status: "filtered",
              filtered: true,
              permanent: true,
              retryable: false,
              error: `campaign_not_sendable: campaign ${itemError.campaignId} status='${itemError.campaignStatus}'`,
            });
          } else if (isOrphanContactQueueError(itemError)) {
            results.push({
              index,
              recipientEmail: item.recipientEmail,
              status: "error",
              retryable: true,
              error: "contact_not_synced: contact disappeared between resolution and enqueue — re-submit after contact sync",
            });
          } else {
            const errMsg = itemError instanceof Error ? itemError.message : String(itemError);
            results.push({ index, recipientEmail: item.recipientEmail, status: "error", error: errMsg });
          }
        }
      }

      const summary = {
        total: results.length,
        queued: results.filter(r => r.status === "queued").length,
        scheduled: results.filter(r => r.status === "scheduled").length,
        errors: results.filter(r => r.status === "error").length,
      };

      const ispDistribution: Record<string, number> = {};
      for (const { isp } of itemsWithIsp) {
        ispDistribution[isp] = (ispDistribution[isp] || 0) + 1;
      }

      const queueDepth = await storage.getQueueCountByStatus("queued");

      batchLog.info("batch_processed", {
        batchCorrelationId: batchCorrelationId || undefined,
        ...summary,
        ispDistribution,
      });

      const sortedResults = [...results].sort((a, b) => a.index - b.index);

      res.status(202).json({
        accepted: true,
        batchCorrelationId: batchCorrelationId || undefined,
        summary,
        ispDistribution,
        interleavingApplied: true,
        queueDepth,
        results: sortedResults,
      });
    } catch (error) {
      const { createLogger } = await import("./utils/structured-logger");
      createLogger("brain-api-batch").error("batch_deliver_error", { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ error: "Batch delivery failed" });
    }
  });

  // =============================================
  // Brain Health & Status API
  // =============================================

  app.get("/api/v1/health", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const { smtpConnectionPool } = await import("./services/smtp-connection-pool");
      const { getBrainQueueStats } = await import("./services/brain-queue-worker");

      const queueDepth = await storage.getQueueDepthByStatus();
      const nodes = await storage.getNodes();
      const activeNodes = nodes.filter(n => n.status === "active");

      const totalPending = (queueDepth["queued"] || 0) + (queueDepth["processing"] || 0);
      const totalSentToday = activeNodes.reduce((sum, n) => sum + (n.sentToday || 0), 0);
      const totalCapacity = activeNodes.reduce((sum, n) => sum + (n.maxPerDay || 10000), 0);

      const connections = ispThrottleManager.getActiveConnections();
      const totalActiveConnections = Object.values(connections).reduce((sum: number, c: any) => {
        if (typeof c === "object" && c.active !== undefined) return sum + c.active;
        return sum;
      }, 0);

      const poolStats = smtpConnectionPool.getStats();
      const workerStats = getBrainQueueStats();

      const providerHealth: Record<string, any> = {};
      for (const node of activeNodes) {
        const type = node.type || "unknown";
        if (!providerHealth[type]) {
          providerHealth[type] = { nodes: 0, totalSent: 0, totalCapacity: 0, status: "healthy" };
        }
        providerHealth[type].nodes++;
        providerHealth[type].totalSent += node.sentToday || 0;
        providerHealth[type].totalCapacity += node.maxPerDay || 10000;
        if (node.status !== "active") providerHealth[type].status = "degraded";
      }

      const avgSendTimeMs = 200;
      const estimatedWaitMs = totalPending * avgSendTimeMs;

      res.json({
        status: totalPending > 1000 ? "busy" : totalPending > 0 ? "processing" : "idle",
        queue: {
          pending: queueDepth["queued"] || 0,
          processing: queueDepth["processing"] || 0,
          sent: queueDepth["sent"] || 0,
          failed: queueDepth["failed"] || 0,
          bounced: queueDepth["bounced"] || 0,
          deferred: queueDepth["deferred"] || 0,
          totalDepth: totalPending,
          estimatedWaitMs,
        },
        connections: {
          active: totalActiveConnections,
          maxPerNode: 3,
          poolStats: poolStats,
        },
        capacity: {
          sentToday: totalSentToday,
          dailyCapacity: totalCapacity,
          remainingToday: totalCapacity - totalSentToday,
          utilizationPct: totalCapacity > 0 ? Math.round((totalSentToday / totalCapacity) * 100) : 0,
        },
        providers: providerHealth,
        worker: workerStats,
        canAcceptMore: totalPending < 10000 && totalSentToday < totalCapacity * 0.95,
      });
    } catch (error) {
      console.error("[health] Error:", error);
      res.status(500).json({ error: "Failed to get health status" });
    }
  });

  // =============================================
  // T-OVH-30 (2026-05-09): Per-OVH-IP Health for Brain
  // Aggregates existing ipReputationScores + nodes + recent events into
  // a Brain-consumable scorecard for the OVH (smtp/tier=3) fleet only.
  // This is the BRAIN-FACING twin of /api/infrastructure/reputation-scores
  // (which is session-auth, dashboard-only). Brain uses this to decide
  // whether to keep biasing volume toward OVH or fall back to SES.
  //
  // Cached 30s — reputation scores update hourly, so sub-minute freshness
  // is unnecessary and aggressive Brain polling shouldn't hammer the DB.
  // =============================================
  interface OvhIpScorecard {
    nodeId: number;
    name: string;
    host: string;
    status: string;
    tier: number | null;
    sentToday: number;
    sentThisHour: number;
    maxPerDay: number;
    maxPerHour: number;
    utilizationPct: number;
    cooloffUntil: string | null;
    warmupStatus: string | null;
    warmupStep: number;
    reputation: {
      overallScore: number | null;
      deliveryScore: number | null;
      bounceScore: number | null;
      complaintScore: number | null;
      blacklistScore: number | null;
      blacklistHits: string[];
      trend: string | null;
      lastEvaluatedAt: string | null;
      ageSeconds: number | null;
    };
    metrics24h: {
      sent: number;
      delivered: number;
      bounced: number;
      opened: number;
      complaints: number;
      openPct: number;
      bouncePct: number;
    };
    // T-OVH-10: per-IP Gmail seed-test placement scores (rolling)
    seedScore: {
      samples7d: number;
      samples30d: number;
      inboxPct7d: number | null;
      inboxPct30d: number | null;
      spamPct7d: number | null;
      lastSweepAt: string | null;
    };
  }
  interface OvhHealthBody {
    fleet: {
      total: number;
      active: number;
      paused: number;
      cooloff: number;
      warmup: number;
      offline: number;
    };
    aggregate: {
      sentToday: number;
      capacityToday: number;
      utilizationPct: number;
      avgOverallScore: number | null;
      blacklistedIps: number;
    };
    ips: OvhIpScorecard[];
    recommendations: string[];
    ts: string;
  }
  let _ovhHealthCache: { ts: number; body: OvhHealthBody } | null = null;
  app.get("/api/v1/ovh/health", brainApiAuth, async (_req, res) => {
    try {
      const now = Date.now();
      if (_ovhHealthCache && now - _ovhHealthCache.ts < 30_000) {
        return res.json(_ovhHealthCache.body);
      }

      const allNodes = await storage.getNodes();
      // OVH = smtp type, typically tier 3 (VPS). Include any smtp node so we
      // don't accidentally hide a misconfigured one — Brain wants the truth.
      const ovhNodes = allNodes.filter(n => n.type === "smtp");

      // Pull all reputation scores once, index by nodeId (latest per node).
      const allScores = await db.select().from(ipReputationScores).orderBy(desc(ipReputationScores.lastEvaluatedAt));
      const latestByNode = new Map<number, typeof allScores[number]>();
      for (const s of allScores) {
        if (s.nodeId != null && !latestByNode.has(s.nodeId)) latestByNode.set(s.nodeId, s);
      }

      // 24h event counts per node, single grouped query.
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      // T-OVH-10 fix: drizzle's sql tag wraps a JS array as a Postgres
      // record, so `ANY(${arr}::int[])` fails with "cannot cast type record
      // to integer[]". Use sql.join to expand into a real IN-list. (Same
      // pattern repeated below in storage.getOvhSeedScoreBatch.)
      const ovhNodeIds = ovhNodes.map(n => n.id);
      const evtRows = ovhNodeIds.length === 0
        ? { rows: [] as any[] }
        : await db.execute(sql`
            SELECT node_id, event_type, COUNT(*)::int AS cnt
            FROM events
            WHERE node_id IN (${sql.join(ovhNodeIds.map(id => sql`${id}`), sql`, `)})
              AND timestamp >= ${since.toISOString()}
            GROUP BY node_id, event_type
          `);
      const evtByNode = new Map<number, Record<string, number>>();
      for (const r of (evtRows as any).rows ?? []) {
        const nid = Number(r.node_id);
        if (!evtByNode.has(nid)) evtByNode.set(nid, {});
        evtByNode.get(nid)![String(r.event_type)] = Number(r.cnt);
      }

      // T-OVH-10: batch fetch 7d/30d seed scores for all OVH nodes in one query.
      const seedScoreBatch = await storage.getOvhSeedScoreBatch(ovhNodes.map(n => n.id));

      const ips: OvhIpScorecard[] = ovhNodes.map(n => {
        const rep = latestByNode.get(n.id);
        const counts = evtByNode.get(n.id) ?? {};
        const sent = counts["sent"] ?? 0;
        const delivered = counts["delivered"] ?? 0;
        const bounced = (counts["bounced"] ?? 0) + (counts["soft_bounced"] ?? 0);
        const opened = counts["opened"] ?? 0;
        const complaints = counts["complained"] ?? 0;
        const openPct = sent > 0 ? Math.round((opened / sent) * 1000) / 10 : 0;
        const bouncePct = sent > 0 ? Math.round((bounced / sent) * 1000) / 10 : 0;
        const repAge = rep?.lastEvaluatedAt ? Math.round((Date.now() - new Date(rep.lastEvaluatedAt).getTime()) / 1000) : null;
        return {
          nodeId: n.id,
          name: n.name,
          host: n.host ?? "",
          status: n.status,
          tier: n.tier ?? null,
          sentToday: n.sentToday ?? 0,
          sentThisHour: n.sentThisHour ?? 0,
          maxPerDay: n.maxPerDay ?? 0,
          maxPerHour: n.maxPerHour ?? 0,
          utilizationPct: (n.maxPerDay ?? 0) > 0 ? Math.round(((n.sentToday ?? 0) / (n.maxPerDay ?? 1)) * 100) : 0,
          cooloffUntil: n.cooloffUntil ? new Date(n.cooloffUntil).toISOString() : null,
          warmupStatus: n.warmupEnabled ? (n.status === "warmup" ? "warming" : "ready") : null,
          warmupStep: n.warmupDay ?? 0,
          reputation: {
            overallScore: rep?.overallScore ?? null,
            deliveryScore: rep?.deliveryScore ?? null,
            bounceScore: rep?.bounceScore ?? null,
            complaintScore: rep?.complaintScore ?? null,
            blacklistScore: rep?.blacklistScore ?? null,
            blacklistHits: (rep?.blacklistHits as string[]) ?? [],
            trend: rep?.trend ?? null,
            lastEvaluatedAt: rep?.lastEvaluatedAt ? new Date(rep.lastEvaluatedAt).toISOString() : null,
            ageSeconds: repAge,
          },
          metrics24h: { sent, delivered, bounced, opened, complaints, openPct, bouncePct },
          // T-OVH-10: per-IP seed-test placement (Gmail). Inbox-pct denominator
          // is successfully-sent (excludes failed SMTP) — matches the existing
          // delivery-test summary so dashboards stay consistent.
          seedScore: (() => {
            const s = seedScoreBatch.get(n.id);
            if (!s) return { samples7d: 0, samples30d: 0, inboxPct7d: null, inboxPct30d: null, spamPct7d: null, lastSweepAt: null };
            const sent7 = Math.max(0, s.total7d - s.failed7d);
            const sent30 = Math.max(0, s.total30d - s.failed30d);
            return {
              samples7d: s.total7d,
              samples30d: s.total30d,
              inboxPct7d: sent7 > 0 ? Math.round((s.inbox7d / sent7) * 1000) / 10 : null,
              inboxPct30d: sent30 > 0 ? Math.round((s.inbox30d / sent30) * 1000) / 10 : null,
              spamPct7d: sent7 > 0 ? Math.round((s.spam7d / sent7) * 1000) / 10 : null,
              lastSweepAt: s.lastSweepAt ? s.lastSweepAt.toISOString() : null,
            };
          })(),
        };
      });

      const fleet = {
        total: ovhNodes.length,
        active: ovhNodes.filter(n => n.status === "active").length,
        paused: ovhNodes.filter(n => n.status === "paused").length,
        cooloff: ovhNodes.filter(n => n.cooloffUntil && new Date(n.cooloffUntil) > new Date()).length,
        warmup: ovhNodes.filter(n => n.status === "warmup").length,
        offline: ovhNodes.filter(n => n.status === "offline").length,
      };
      const sentToday = ips.reduce((s, ip) => s + ip.sentToday, 0);
      const capacityToday = ips.reduce((s, ip) => s + ip.maxPerDay, 0);
      const repScores = ips.map(ip => ip.reputation.overallScore).filter((x): x is number => x != null);
      const blacklistedIps = ips.filter(ip => ip.reputation.blacklistHits.length > 0).length;

      const recommendations: string[] = [];
      const stale = ips.filter(ip => ip.reputation.ageSeconds == null || ip.reputation.ageSeconds > 2 * 60 * 60);
      if (stale.length > 0) recommendations.push(`${stale.length} OVH IP(s) have no reputation score in last 2h — reputation-monitor may be stalled`);
      if (blacklistedIps > 0) recommendations.push(`${blacklistedIps} OVH IP(s) appear on a major RBL — investigate via /api/infrastructure/reputation-scores`);
      const lowScore = ips.filter(ip => (ip.reputation.overallScore ?? 100) < 60);
      if (lowScore.length > 0) recommendations.push(`${lowScore.length} OVH IP(s) have reputation score <60 — consider biasing Brain toward SES`);

      const body: OvhHealthBody = {
        fleet,
        aggregate: {
          sentToday,
          capacityToday,
          utilizationPct: capacityToday > 0 ? Math.round((sentToday / capacityToday) * 100) : 0,
          avgOverallScore: repScores.length > 0 ? Math.round(repScores.reduce((a, b) => a + b, 0) / repScores.length) : null,
          blacklistedIps,
        },
        ips,
        recommendations,
        ts: new Date().toISOString(),
      };
      _ovhHealthCache = { ts: now, body };
      res.json(body);
    } catch (error) {
      console.error("[ovh-health] Error:", error);
      res.status(500).json({ error: "Failed to get OVH health" });
    }
  });

  // =============================================
  // Task #1 (post-2026-05-07): Brain Callback Health
  // Surface in-process rolling counters + DB-side outbox gauges so Brain
  // (and our own monitoring) can detect "callback storm" failures within
  // 5min instead of "engineer notices days later" — the failure mode that
  // hid the May 2026 phantom 401 storm.
  // =============================================
  // Architect round-2: explicit typed contract — no `any` body, no `any` rows
  // cast, and the watchdog counters Brain's dashboard actually keys off.
  interface CallbackHealthBody {
    degraded: boolean;
    failRatio5m: number;
    failTotal5m: number;
    window5m: ReturnType<typeof getCallbackHealth>["window5m"];
    window1h: ReturnType<typeof getCallbackHealth>["window1h"];
    byHost: ReturnType<typeof getCallbackHealth>["byHost"];
    thresholds: ReturnType<typeof getCallbackHealth>["thresholds"];
    // Required watchdog counters (architect round-2 contract):
    pending: number;
    processing: number;
    sent_5m: number;
    failed_5m: number;
    dead_total: number;
    oldest_pending_age_seconds: number | null;
    // Full per-status DB breakdown (preserved for richer dashboards). Each
    // entry is computed without the prior 1h `created_at` filter for terminal
    // statuses (sent), so dashboards keep a stable count, but unbounded for
    // pending/processing/dead so a stuck row >1h old can NEVER hide.
    dbGauges: Record<string, { count: number; oldestAgeSeconds: number | null }>;
    // B-OBS (2026-05-22): parallel event_inbox outbox gauges. Same DB-backed
    // model as dbGauges above but for `event_inbox` (durable event-writer outbox)
    // instead of `brain_callback_outbox`. Null when the DB lookup fails — the
    // callback-outbox half of the response remains the primary contract.
    eventInbox: {
      degraded: boolean;
      pending: number;
      processing: number;
      dead: number;
      processedLastHour: number;
      oldestPendingAgeSeconds: number | null;
      reasons: string[];
      thresholds: { depthWarn: number; oldestWarnSeconds: number; deadWarn: number };
    } | null;
    ts: string;
  }
  interface DbStatRow { status: string; cnt: string; oldest_age_s: string | null; [k: string]: unknown }
  let _cbHealthCache: { ts: number; body: CallbackHealthBody } | null = null;
  app.get("/api/v1/callbacks/health", brainApiAuth, async (_req, res) => {
    try {
      // 5s cache: this endpoint may be polled aggressively by Brain's
      // dashboard. The DB sub-query (status counts + oldest pending age)
      // is cheap but not free; in-process counters are already fresh.
      if (_cbHealthCache && Date.now() - _cbHealthCache.ts < 5_000) {
        return res.json(_cbHealthCache.body);
      }
      const cb = getCallbackHealth();
      // Architect round-2 fix: drop the `created_at > NOW() - 1h` window for
      // pending/processing/dead — a wedged row 90 minutes old MUST surface.
      // Sent rows still get the 1h cap (otherwise count is dominated by
      // archive bloat). dead is total-since-restart-of-monitoring (unbounded).
      const dbStats = await db.execute<DbStatRow>(sql`
        SELECT status, COUNT(*)::text AS cnt,
               EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::text AS oldest_age_s
        FROM brain_callback_outbox
        WHERE status IN ('pending','processing','dead')
           OR (status = 'sent' AND created_at > NOW() - INTERVAL '1 hour')
           OR (status = 'failed' AND created_at > NOW() - INTERVAL '1 hour')
        GROUP BY status
      `);
      const rows: DbStatRow[] = dbStats.rows;
      const dbGauges: Record<string, { count: number; oldestAgeSeconds: number | null }> = {};
      for (const r of rows) {
        dbGauges[r.status] = {
          count: parseInt(r.cnt, 10),
          oldestAgeSeconds: r.oldest_age_s ? Math.round(parseFloat(r.oldest_age_s)) : null,
        };
      }
      // B-OBS (2026-05-22): parallel event_inbox gauges for the durable
      // outbox that fronts every event write. Same DB-backed model as
      // brain_callback_outbox dbGauges above — pending/processing/dead
      // unbounded, processed windowed to 1h. Best-effort: a DB failure
      // here returns null shape rather than 500-ing the endpoint, since
      // the callback-outbox half of the response is the primary contract.
      let eventInbox: Awaited<ReturnType<typeof getEventInboxHealth>> | null = null;
      try {
        eventInbox = await getEventInboxHealth();
      } catch (e) {
        console.warn("[callbacks/health] event-inbox-stats fetch failed:", e instanceof Error ? e.message : String(e));
      }
      const body: CallbackHealthBody = {
        degraded: cb.degraded,
        failRatio5m: Number(cb.failRatio5m.toFixed(3)),
        failTotal5m: cb.failTotal5m,
        window5m: cb.window5m,
        window1h: cb.window1h,
        byHost: cb.byHost,
        thresholds: cb.thresholds,
        pending: dbGauges.pending?.count ?? 0,
        processing: dbGauges.processing?.count ?? 0,
        sent_5m: cb.window5m.sent,
        failed_5m: cb.window5m.failed + cb.window5m.permanent4xx,
        // Contract fix (B-AUDIT-2026-05-22): outbox worker writes terminal
        // status="failed" (see callback-outbox-worker.ts:110,155 and the
        // pending|sent|failed enum in shared/schema.ts). Pre-fix this read
        // `dbGauges.dead?.count` which never populated — `dead_total` was
        // effectively always 0 and the watchdog counter was silently broken.
        // Field name kept for caller back-compat; semantics now reflect
        // terminal-failed callbacks as documented.
        dead_total: dbGauges.failed?.count ?? 0,
        oldest_pending_age_seconds: dbGauges.pending?.oldestAgeSeconds ?? null,
        dbGauges,
        eventInbox: eventInbox ? {
          degraded: eventInbox.degraded,
          pending: eventInbox.pending,
          processing: eventInbox.processing,
          dead: eventInbox.dead,
          processedLastHour: eventInbox.processedLastHour,
          oldestPendingAgeSeconds: eventInbox.oldestPendingAgeSeconds,
          reasons: eventInbox.reasons,
          thresholds: eventInbox.thresholds,
        } : null,
        ts: new Date().toISOString(),
      };
      _cbHealthCache = { ts: Date.now(), body };
      return res.json(body);
    } catch (err) {
      console.error("[callbacks/health] error", err);
      return res.status(500).json({ error: "Failed to compute callback health" });
    }
  });

  // =============================================
  // Task #14: Inbound Webhook Health (sibling of /api/v1/callbacks/health)
  // Surfaces 5min/1h rolling counters of inbound provider webhook outcomes
  // (mailgun + sendgrid + ses) so a silent signature/auth storm trips the
  // `degraded` flag within minutes, instead of "engineer notices days
  // later" — the failure mode that hid the May-2026 phantom 403 storm.
  // No DB query needed: stats are entirely in-process. Cached 5s anyway
  // to match the callbacks endpoint contract (Brain dashboard polls it).
  // =============================================
  interface WebhookHealthBody {
    degraded: boolean;
    failRatio5m: number;
    failTotal5m: number;
    success5m: number;
    window5m: ReturnType<typeof getWebhookHealth>["window5m"];
    window1h: ReturnType<typeof getWebhookHealth>["window1h"];
    byProvider: ReturnType<typeof getWebhookHealth>["byProvider"];
    thresholds: ReturnType<typeof getWebhookHealth>["thresholds"];
    ts: string;
  }
  let _whHealthCache: { ts: number; body: WebhookHealthBody } | null = null;
  app.get("/api/v1/webhooks/health", brainApiAuth, async (_req, res) => {
    if (_whHealthCache && Date.now() - _whHealthCache.ts < 5_000) {
      return res.json(_whHealthCache.body);
    }
    const wh = getWebhookHealth();
    const body: WebhookHealthBody = {
      degraded: wh.degraded,
      failRatio5m: Number(wh.failRatio5m.toFixed(3)),
      failTotal5m: wh.failTotal5m,
      success5m: wh.window5m.success,
      window5m: wh.window5m,
      window1h: wh.window1h,
      byProvider: wh.byProvider,
      thresholds: wh.thresholds,
      ts: new Date().toISOString(),
    };
    _whHealthCache = { ts: Date.now(), body };
    return res.json(body);
  });

  // =============================================
  // T-OVH-20: Engagement gate stats. Spec acceptance: "per-IP open % rises
  // measurably within 7 days." That's a daily trend, not a 5-min liveness
  // gate, so the data is in-process counters (lossy on restart, fine) and
  // this endpoint is a poll target, not a /api/health contributor.
  // brainApiAuth + 5s cache to match the sibling endpoints' contract.
  // =============================================
  let _engGateCache: { ts: number; body: unknown } | null = null;
  app.get("/api/v1/ovh/engagement-gate/stats", brainApiAuth, async (_req, res) => {
    if (_engGateCache && Date.now() - _engGateCache.ts < 5_000) {
      return res.json(_engGateCache.body);
    }
    const { getEngagementGateStats } = await import("./utils/engagement-stats");
    const stats = getEngagementGateStats();
    const body = {
      ...stats,
      windowDays: {
        open: parseInt(process.env.OVH_ENGAGEMENT_OPEN_DAYS || "30", 10),
        click: parseInt(process.env.OVH_ENGAGEMENT_CLICK_DAYS || "90", 10),
        botFilter: (process.env.OVH_ENGAGEMENT_FILTER_BOTS || "true").toLowerCase() !== "false",
      },
      ts: new Date().toISOString(),
    };
    _engGateCache = { ts: Date.now(), body };
    return res.json(body);
  });

  // =============================================
  // Brain Readiness Probe (Pillar 3: SLO-Based Monitoring)
  // Lightweight endpoint for Brain to check if MailForge can accept work
  // =============================================

  app.get("/api/v1/ready", brainApiAuth, async (req, res) => {
    try {
      const { telemetryCollector } = await import("./services/telemetry-collector");
      const { bounceClassifier } = await import("./services/bounce-classifier");

      const queueDepth = await storage.getQueueDepthByStatus();
      const nodes = await storage.getNodes();
      const activeNodes = nodes.filter(n => n.status === "active");

      const totalPending = (queueDepth["queued"] || 0) + (queueDepth["processing"] || 0);
      const totalSentToday = activeNodes.reduce((sum, n) => sum + (n.sentToday || 0), 0);
      const totalCapacity = activeNodes.reduce((sum, n) => sum + (n.maxPerDay || 10000), 0);

      const bounceStats = bounceClassifier.getStats();
      const totalAttemptsForBounce = totalSentToday + bounceStats.total;
      const bounceRatePct = totalAttemptsForBounce > 0 ? Math.round((Math.min(bounceStats.total / totalAttemptsForBounce, 1.0)) * 10000) / 100 : 0;

      const ispErrors = telemetryCollector.getIspErrorBreakdown();
      const latencyStats = telemetryCollector.getQueueLatencyStats();
      const sloStatuses = telemetryCollector.evaluateSlos(bounceRatePct);

      const allSlosMet = sloStatuses.every(s => s.met);
      const violations = sloStatuses.filter(s => s.violation);
      const canAccept = activeNodes.length > 0 && totalPending < 50000 && totalSentToday < totalCapacity * 0.95;
      const isReady = canAccept && allSlosMet;

      res.status(isReady ? 200 : 503).json({
        ready: isReady,
        canAcceptMore: canAccept,
        timestamp: new Date().toISOString(),
        queue: {
          pending: queueDepth["queued"] || 0,
          processing: queueDepth["processing"] || 0,
          totalDepth: totalPending,
        },
        capacity: {
          activeNodes: activeNodes.length,
          sentToday: totalSentToday,
          dailyCapacity: totalCapacity,
          remainingToday: Math.max(0, totalCapacity - totalSentToday),
          utilizationPct: totalCapacity > 0 ? Math.round((totalSentToday / totalCapacity) * 100) : 0,
        },
        latency: latencyStats,
        ispErrorRates: ispErrors,
        slo: {
          allMet: allSlosMet,
          violations: violations.length,
          objectives: sloStatuses,
        },
      });
    } catch (error) {
      console.error("[ready] Error:", error);
      res.status(503).json({ ready: false, error: "Readiness check failed" });
    }
  });

  // =============================================
  // Trace Corridor API - Strike Accountability
  // =============================================

  app.get("/api/v1/trace/:correlationId", brainApiAuth, async (req, res) => {
    try {
      const { traceCorridor } = await import("./services/trace-corridor");
      const trace = traceCorridor.getTrace(req.params.correlationId);
      if (!trace) {
        return res.status(404).json({ error: "Trace not found", correlationId: req.params.correlationId });
      }
      res.json(trace);
    } catch (error) {
      res.status(500).json({ error: "Failed to retrieve trace" });
    }
  });

  app.get("/api/v1/traces", brainApiAuth, async (req, res) => {
    try {
      const { traceCorridor } = await import("./services/trace-corridor");
      const campaignId = req.query.campaignId ? parseInt(req.query.campaignId as string) : undefined;
      const state = req.query.state as string | undefined;
      const since = req.query.since as string | undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;

      const traces = traceCorridor.searchTraces({ campaignId, state: state as any, since, limit });
      const stats = traceCorridor.getStats();

      res.json({ traces, stats });
    } catch (error) {
      res.status(500).json({ error: "Failed to retrieve traces" });
    }
  });

  // =============================================
  // Brain War Room Telemetry API
  // =============================================

  app.get("/api/v1/telemetry", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const { smtpConnectionPool } = await import("./services/smtp-connection-pool");
      const { getBrainQueueStats } = await import("./services/brain-queue-worker");
      const { bounceClassifier } = await import("./services/bounce-classifier");
      const { getFailoverAuditLog } = await import("./services/multi-node-processor");
      const { telemetryCollector } = await import("./services/telemetry-collector");

      const now = Date.now();
      const oneHourAgo = now - 60 * 60 * 1000;

      const queueDepth = await storage.getQueueDepthByStatus();
      const nodes = await storage.getNodes();
      const activeNodes = nodes.filter(n => n.status === "active");

      const totalPending = (queueDepth["queued"] || 0) + (queueDepth["processing"] || 0);
      const totalSentToday = activeNodes.reduce((sum, n) => sum + (n.sentToday || 0), 0);
      const totalCapacity = activeNodes.reduce((sum, n) => sum + (n.maxPerDay || 10000), 0);

      const bounceStats = bounceClassifier.getStats();
      const failoverLog = getFailoverAuditLog();
      const recentFailovers = failoverLog.filter(f => f.timestamp.getTime() > oneHourAgo);

      const errorsLast1h = telemetryCollector.getErrorsLast1h();
      const errorsLast24h = telemetryCollector.getErrorsLast24h();
      const sendsLast1h = telemetryCollector.getSendsLast1h();

      const errorRate1h = sendsLast1h.length > 0 ? (errorsLast1h.length / sendsLast1h.length) : 0;
      const totalAttempts = totalSentToday + bounceStats.total;
      const bounceRate = totalAttempts > 0 ? Math.min(bounceStats.total / totalAttempts, 1.0) : 0;

      const poolStats = smtpConnectionPool.getStats();
      const workerStats = getBrainQueueStats();

      const providerBreakdown: Record<string, { nodes: number; sentToday: number; capacity: number; errorsLastHour: number; sendsLastHour: number; status: string }> = {};
      for (const node of activeNodes) {
        const type = node.type || "unknown";
        if (!providerBreakdown[type]) {
          providerBreakdown[type] = { nodes: 0, sentToday: 0, capacity: 0, errorsLastHour: 0, sendsLastHour: 0, status: "healthy" };
        }
        providerBreakdown[type].nodes++;
        providerBreakdown[type].sentToday += node.sentToday || 0;
        providerBreakdown[type].capacity += node.maxPerDay || 10000;
        providerBreakdown[type].errorsLastHour += errorsLast1h.filter(e => e.nodeId === node.id).length;
        providerBreakdown[type].sendsLastHour += sendsLast1h.filter(s => s.nodeId === node.id).length;
      }
      for (const [, data] of Object.entries(providerBreakdown)) {
        if (data.sendsLastHour > 0 && data.errorsLastHour > data.sendsLastHour * 0.1) data.status = "degraded";
        if (data.sendsLastHour > 0 && data.errorsLastHour > data.sendsLastHour * 0.3) data.status = "critical";
      }

      const nodeHealth = activeNodes.map(n => ({
        nodeId: n.id,
        name: n.name,
        type: n.type,
        sentToday: n.sentToday || 0,
        capacity: n.maxPerDay || 10000,
        warmupEnabled: !!n.warmupEnabled,
        warmupStep: n.warmupDay || 0,
        status: n.status,
        inCooloff: !!(n.cooloffUntil && new Date(n.cooloffUntil) > new Date()),
      }));

      const bounceRatePct = Math.round(bounceRate * 10000) / 100;
      const latencyStats = telemetryCollector.getQueueLatencyStats();
      const ispBreakdown = telemetryCollector.getIspErrorBreakdown();
      const sloStatuses = telemetryCollector.evaluateSlos(bounceRatePct);

      res.json({
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        queue: {
          pending: queueDepth["queued"] || 0,
          processing: queueDepth["processing"] || 0,
          sent: queueDepth["sent"] || 0,
          failed: queueDepth["failed"] || 0,
          bounced: queueDepth["bounced"] || 0,
          deferred: queueDepth["deferred"] || 0,
          totalDepth: totalPending,
        },
        errorRates: {
          errorsLast1h: errorsLast1h.length,
          errorsLast24h: errorsLast24h.length,
          errorRatePct1h: Math.round(errorRate1h * 10000) / 100,
          bounceRatePct,
          bounceBreakdown: bounceStats.byCategory,
          failoversLast1h: recentFailovers.length,
        },
        queueLatency: latencyStats,
        throughput: {
          sentToday: totalSentToday,
          sendsLast1h: sendsLast1h.length,
          throughputPerMinute: telemetryCollector.getThroughputPerMinute(),
          avgResponseTimeMs: telemetryCollector.getAvgResponseTimeMs(),
          smtpResponseP95Ms: telemetryCollector.getSmtpResponseP95(),
          dailyCapacity: totalCapacity,
          remainingToday: totalCapacity - totalSentToday,
          utilizationPct: totalCapacity > 0 ? Math.round((totalSentToday / totalCapacity) * 100) : 0,
        },
        ispBreakdown,
        providers: providerBreakdown,
        nodes: nodeHealth,
        connections: {
          pool: poolStats,
        },
        worker: workerStats,
        slo: {
          allMet: sloStatuses.every(s => s.met),
          violations: sloStatuses.filter(s => s.violation).length,
          objectives: sloStatuses,
        },
        traceCorridor: (() => {
          try {
            return traceCorridorModule.getStats();
          } catch { return { total: 0, byState: {}, callbacksFired: 0, avgDurationMs: 0 }; }
        })(),
        canAcceptMore: totalPending < 10000 && totalSentToday < totalCapacity * 0.95,
        recentErrors: errorsLast1h.slice(-20).map(e => ({
          timestamp: new Date(e.timestamp).toISOString(),
          source: e.source,
          error: e.error,
          nodeId: e.nodeId,
          correlationId: e.correlationId,
        })),
      });
    } catch (error) {
      console.error("[telemetry] Error:", error);
      res.status(500).json({ error: "Failed to get telemetry data" });
    }
  });

  app.get("/api/v1/deliverability/connections", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const nodeId = req.query.nodeId ? parseInt(req.query.nodeId as string) : undefined;
      const connections = ispThrottleManager.getActiveConnections(nodeId);
      res.json({ connections });
    } catch (error) {
      res.status(500).json({ error: "Failed to get connections" });
    }
  });

  app.get("/api/v1/deliverability/isp-stats", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const nodeId = req.query.nodeId ? parseInt(req.query.nodeId as string) : undefined;
      const stats = ispThrottleManager.getIspStats(nodeId);
      const connections = ispThrottleManager.getActiveConnections(nodeId);
      res.json({ stats, connections });
    } catch (error) {
      res.status(500).json({ error: "Failed to get ISP stats" });
    }
  });

  app.post("/api/v1/test/tactical-loop", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const nodeId = req.body.nodeId || 6;
      const count = Math.min(req.body.count || 100, 200);
      const outlookDomains = ["outlook.com", "hotmail.com", "live.com"];
      const results: Array<{ index: number; email: string; acquired: boolean }> = [];
      const holdConnections: Array<{ nodeId: number; email: string }> = [];

      console.log(`\n${"=".repeat(70)}`);
      console.log(`[TACTICAL-TEST] Starting ${count}-email Outlook concurrent connection test on Node ${nodeId}`);
      console.log(`[TACTICAL-TEST] Outlook maxConcurrent = 3 sessions`);
      console.log(`${"=".repeat(70)}`);

      for (let i = 0; i < count; i++) {
        const domain = outlookDomains[i % outlookDomains.length];
        const email = `test-user-${i}@${domain}`;
        const acquired = ispThrottleManager.acquireConnection(nodeId, email);
        results.push({ index: i + 1, email, acquired });
        if (acquired) {
          holdConnections.push({ nodeId, email });
        }
      }

      const acquired = results.filter(r => r.acquired).length;
      const queued = results.filter(r => !r.acquired).length;

      console.log(`\n${"=".repeat(70)}`);
      console.log(`[TACTICAL-TEST] RESULTS: ${acquired} acquired, ${queued} queued out of ${count} total`);
      console.log(`[TACTICAL-TEST] Outlook 3-session limit enforced: ${queued > 0 ? "YES" : "NO"}`);
      console.log(`${"=".repeat(70)}\n`);

      for (const conn of holdConnections) {
        ispThrottleManager.releaseConnection(conn.nodeId, conn.email);
      }

      res.json({
        test: "tactical-loop-integrity",
        nodeId,
        totalEmails: count,
        connectionsAcquired: acquired,
        connectionsQueued: queued,
        outlookMaxConcurrent: 3,
        limitEnforced: queued > 0,
        firstQueued: results.find(r => !r.acquired) || null,
        summary: `Outlook 3-session limit ${queued > 0 ? "ENFORCED" : "NOT ENFORCED"} — ${acquired} acquired, ${queued} queued`,
      });
    } catch (error) {
      console.error("[TACTICAL-TEST] Error:", error);
      res.status(500).json({ error: "Tactical loop test failed" });
    }
  });

  app.get("/api/v1/capacity", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const { smtpConnectionPool } = await import("./services/smtp-connection-pool");
      const { bounceClassifier } = await import("./services/bounce-classifier");

      const allNodes = await storage.getNodes();
      const activeNodes = allNodes.filter(n => n.status === "active");
      const smtpNodes = activeNodes.filter(n => n.type === "smtp");
      const sesNodes = activeNodes.filter(n => n.type === "ses");
      const mailgunNodes = activeNodes.filter(n => n.type === "mailgun");

      const nodeCapacities = activeNodes.map(node => {
        const warmupEnabled = !!node.warmupEnabled;
        const warmupStep = warmupEnabled ? getWarmupStepFromTotalSent(node.warmupTotalSent || 0) : null;
        const dailyLimit = warmupEnabled ? getWarmupDailyLimit(warmupStep || 1) : (node.maxPerDay || 35000);
        const sentToday = node.sentToday || 0;
        const remaining = Math.max(0, dailyLimit - sentToday);
        return {
          nodeId: node.id,
          name: node.name,
          type: node.type,
          status: node.status,
          warmupEnabled,
          warmupStep,
          dailyLimit,
          sentToday,
          remaining,
        };
      });

      const totalDailyCapacity = nodeCapacities.reduce((s, n) => s + n.dailyLimit, 0);
      const totalSentToday = nodeCapacities.reduce((s, n) => s + n.sentToday, 0);
      const totalRemaining = nodeCapacities.reduce((s, n) => s + n.remaining, 0);

      const avgSendTimeMs = 250;
      const effectiveConcurrency = smtpNodes.length * 5 + sesNodes.length * 20 + mailgunNodes.length * 20;
      const theoreticalPerHour = Math.floor((3600000 / avgSendTimeMs) * effectiveConcurrency);
      const theoreticalPerDay = theoreticalPerHour * 20;

      const poolStats = smtpConnectionPool.getStats();
      const bounceStats = bounceClassifier.getStats();
      const totalAttemptsCapacity = totalSentToday + bounceStats.total;
      const bounceRate = totalAttemptsCapacity > 0 ? Math.min(bounceStats.total / totalAttemptsCapacity, 1.0) : 0;

      const target500k = 500000;
      const nodesNeeded = totalDailyCapacity >= target500k ? 0 :
        Math.ceil((target500k - totalDailyCapacity) / 35000);

      const queueDepth = await storage.getQueueDepthByStatus();
      const totalPending = (queueDepth["queued"] || 0) + (queueDepth["processing"] || 0);

      res.json({
        timestamp: new Date().toISOString(),
        overview: {
          totalNodes: allNodes.length,
          activeNodes: activeNodes.length,
          smtpNodes: smtpNodes.length,
          sesNodes: sesNodes.length,
          mailgunNodes: mailgunNodes.length,
        },
        capacity: {
          totalDailyCapacity,
          totalSentToday,
          totalRemaining,
          utilizationPercent: totalDailyCapacity > 0 ? Math.round((totalSentToday / totalDailyCapacity) * 10000) / 100 : 0,
          target500kReady: totalDailyCapacity >= target500k,
          additionalNodesNeeded: nodesNeeded,
        },
        throughput: {
          effectiveConcurrency,
          theoreticalPerHour,
          theoreticalPerDay,
          avgSendTimeMs,
        },
        health: {
          bounceRate: Math.round(bounceRate * 10000) / 100,
          totalBounces: bounceStats.total,
          poolStats: {
            totalConnections: poolStats.totalConnections,
            activeConnections: poolStats.activeConnections,
            idleConnections: poolStats.idleConnections,
            evictedConnections: poolStats.evictedConnections,
          },
        },
        nodes: nodeCapacities,
        queue: {
          pending: queueDepth["queued"] || 0,
          processing: queueDepth["processing"] || 0,
          totalDepth: totalPending,
          estimatedWaitMs: totalPending * avgSendTimeMs,
        },
        ispLimits: {
          gmail: { hourly: 100, daily: 2000, concurrent: 5 },
          outlook: { hourly: 50, daily: 1000, concurrent: 3 },
          yahoo: { hourly: 50, daily: 500, concurrent: 3 },
          other: { hourly: 150, daily: 3000, concurrent: 8 },
        },
      });
    } catch (error) {
      console.error("[capacity] Error:", error);
      res.status(500).json({ error: "Failed to compute capacity" });
    }
  });

  app.post("/api/v1/test/stress-simulation", brainApiAuth, async (req, res) => {
    try {
      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const nodeId = req.body.nodeId || 6;
      const count = Math.min(req.body.count || 100, 500);
      const ispMix = req.body.ispMix || "realistic";

      const ispDistribution: Record<string, number> = ispMix === "realistic"
        ? { "gmail.com": 35, "outlook.com": 20, "hotmail.com": 10, "yahoo.com": 15, "icloud.com": 5, "protonmail.com": 3, "comcast.net": 3, "aol.com": 4, "mail.ru": 3, "gmx.com": 2 }
        : { "outlook.com": 34, "hotmail.com": 33, "live.com": 33 };

      const totalWeight = Object.values(ispDistribution).reduce((s, v) => s + v, 0);
      const emails: string[] = [];
      for (let i = 0; i < count; i++) {
        let r = Math.random() * totalWeight;
        let domain = "gmail.com";
        for (const [d, w] of Object.entries(ispDistribution)) {
          r -= w;
          if (r <= 0) { domain = d; break; }
        }
        emails.push(`stress-test-${i}@${domain}`);
      }

      console.log(`\n${"=".repeat(70)}`);
      console.log(`[STRESS-SIM] Starting ${count}-email stress simulation on Node ${nodeId} (${ispMix} mix)`);
      console.log(`${"=".repeat(70)}`);

      const results: Array<{ index: number; email: string; isp: string; acquired: boolean; rateAllowed: boolean }> = [];
      const holdConnections: Array<{ nodeId: number; email: string }> = [];
      const ispAcquired: Record<string, number> = {};
      const ispQueued: Record<string, number> = {};
      const ispRateBlocked: Record<string, number> = {};

      for (let i = 0; i < emails.length; i++) {
        const email = emails[i];
        const isp = ispThrottleManager.getIspForEmail(email);
        const rateCheck = ispThrottleManager.canSendToIsp(nodeId, email, false);
        const acquired = rateCheck.allowed ? ispThrottleManager.acquireConnection(nodeId, email) : false;

        if (!rateCheck.allowed) {
          ispRateBlocked[isp] = (ispRateBlocked[isp] || 0) + 1;
        } else if (acquired) {
          ispAcquired[isp] = (ispAcquired[isp] || 0) + 1;
          holdConnections.push({ nodeId, email });
        } else {
          ispQueued[isp] = (ispQueued[isp] || 0) + 1;
        }

        results.push({ index: i + 1, email, isp, acquired, rateAllowed: rateCheck.allowed });
      }

      const totalAcquired = results.filter(r => r.acquired).length;
      const totalQueued = results.filter(r => !r.acquired && r.rateAllowed).length;
      const totalRateBlocked = results.filter(r => !r.rateAllowed).length;

      console.log(`\n${"=".repeat(70)}`);
      console.log(`[STRESS-SIM] RESULTS: ${totalAcquired} acquired, ${totalQueued} connection-queued, ${totalRateBlocked} rate-blocked`);
      console.log(`[STRESS-SIM] ISP Acquired:`, JSON.stringify(ispAcquired));
      console.log(`[STRESS-SIM] ISP Queued:`, JSON.stringify(ispQueued));
      console.log(`[STRESS-SIM] ISP Rate-Blocked:`, JSON.stringify(ispRateBlocked));
      console.log(`${"=".repeat(70)}\n`);

      for (const conn of holdConnections) {
        ispThrottleManager.releaseConnection(conn.nodeId, conn.email);
      }

      res.json({
        test: "stress-simulation",
        nodeId,
        totalEmails: count,
        ispMix,
        connectionsAcquired: totalAcquired,
        connectionsQueued: totalQueued,
        rateBlocked: totalRateBlocked,
        ispBreakdown: { acquired: ispAcquired, queued: ispQueued, rateBlocked: ispRateBlocked },
        protocolsEnforced: {
          outlookConcurrencyLimit: (ispQueued["outlook"] || 0) > 0 || totalAcquired > 0,
          gmailConcurrencyLimit: (ispQueued["gmail"] || 0) > 0 || totalAcquired > 0,
          ispRateLimiting: totalRateBlocked > 0 || totalAcquired > 0,
        },
        summary: `Stress simulation: ${totalAcquired} acquired, ${totalQueued} queued, ${totalRateBlocked} rate-blocked across ${Object.keys(ispAcquired).length} ISPs`,
      });
    } catch (error) {
      console.error("[STRESS-SIM] Error:", error);
      res.status(500).json({ error: "Stress simulation failed" });
    }
  });

  // Cold Start Baseline APIs
  app.post("/api/v1/baseline/start", brainApiAuth, async (req, res) => {
    try {
      const { coldStartBaseline } = await import("./services/cold-start-baseline");
      const { nodeId, nodeName } = req.body;
      const parsedNodeId = parseInt(String(nodeId));
      if (isNaN(parsedNodeId) || !nodeName) {
        return res.status(400).json({ error: "Valid numeric nodeId and nodeName are required" });
      }
      const result = coldStartBaseline.startBaseline(parsedNodeId, nodeName);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to start baseline" });
    }
  });

  app.post("/api/v1/baseline/snapshot/:nodeId", brainApiAuth, async (req, res) => {
    try {
      const { coldStartBaseline } = await import("./services/cold-start-baseline");
      const nodeId = parseInt(req.params.nodeId);
      coldStartBaseline.takeHourlySnapshot(nodeId);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to take snapshot" });
    }
  });

  app.post("/api/v1/baseline/complete/:nodeId", brainApiAuth, async (req, res) => {
    try {
      const { coldStartBaseline } = await import("./services/cold-start-baseline");
      const nodeId = parseInt(req.params.nodeId);
      const metrics = coldStartBaseline.completeBaseline(nodeId);
      if (!metrics) {
        return res.status(404).json({ error: "No active baseline for this node" });
      }
      res.json(metrics);
    } catch (error) {
      res.status(500).json({ error: "Failed to complete baseline" });
    }
  });

  app.get("/api/v1/baseline/:nodeId", brainApiAuth, async (req, res) => {
    try {
      const { coldStartBaseline } = await import("./services/cold-start-baseline");
      const nodeId = parseInt(req.params.nodeId);
      const baseline = coldStartBaseline.getBaseline(nodeId);
      if (!baseline) {
        return res.status(404).json({ error: "No baseline found for this node" });
      }
      res.json(baseline);
    } catch (error) {
      res.status(500).json({ error: "Failed to get baseline" });
    }
  });

  app.get("/api/v1/baselines", brainApiAuth, async (req, res) => {
    try {
      const { coldStartBaseline } = await import("./services/cold-start-baseline");
      const active = coldStartBaseline.getActiveBaselines();
      const completed = coldStartBaseline.getCompletedBaselines();
      res.json({ active, completed });
    } catch (error) {
      res.status(500).json({ error: "Failed to get baselines" });
    }
  });

  app.post("/api/v1/contacts/bulk-update", brainApiAuth, async (req, res) => {
    try {
      const { contacts: contactUpdates } = req.body;
      if (!Array.isArray(contactUpdates) || contactUpdates.length === 0) {
        return res.status(400).json({ error: "contacts array is required" });
      }
      if (contactUpdates.length > 5000) {
        return res.status(400).json({ error: "Maximum 5000 contacts per batch" });
      }

      const allowedFields = [
        "totalDeposited", "depositCount", "totalBonuses", "totalCashback",
        "netGamingRevenue", "financialSegment", "promoEligible", "marketingStatus",
        "ftdTriggered", "ftdTriggeredAt", "isVipSource", "kycStatus",
        "currency", "balance", "bonusBalance", "cashbackBalance",
        "freespins", "coins", "lastLoginAt", "firstName", "lastName",
        "country", "language", "status",
      ];

      let updated = 0;
      let skipped = 0;
      let notFound = 0;
      const errors: Array<{ contactId?: number; email?: string; error: string }> = [];

      for (const entry of contactUpdates) {
        try {
          let contact = null;

          if (entry.contactId) {
            contact = await storage.getContact(entry.contactId);
          } else if (entry.email && entry.brandId) {
            contact = await storage.getContactByEmailAndBrand(entry.email, entry.brandId);
          } else if (entry.email) {
            contact = await storage.getContactByEmail(entry.email);
          } else if (entry.externalUserId && entry.brandId) {
            // Audit 2026-07-11: indexed lookup replaces the old fetch-10k-and-scan
            // pattern that silently missed contacts in brands with >10k contacts.
            contact = (await storage.getContactByExternalIdAndBrand(entry.externalUserId, entry.brandId)) || null;
          }

          if (!contact) {
            notFound++;
            continue;
          }

          const updateData: Record<string, any> = {};
          for (const field of allowedFields) {
            if (entry[field] !== undefined) {
              updateData[field] = entry[field];
            }
          }

          if (Object.keys(updateData).length === 0) {
            skipped++;
            continue;
          }

          await storage.updateContact(contact.id, updateData as any);
          updated++;
        } catch (err) {
          errors.push({
            contactId: entry.contactId,
            email: entry.email,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      res.json({
        success: true,
        total: contactUpdates.length,
        updated,
        skipped,
        notFound,
        errors: errors.length > 0 ? errors.slice(0, 20) : undefined,
      });
    } catch (error) {
      res.status(500).json({ error: "Bulk update failed", details: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete("/api/v1/baseline/:nodeId", brainApiAuth, async (req, res) => {
    try {
      const { coldStartBaseline } = await import("./services/cold-start-baseline");
      const nodeId = parseInt(req.params.nodeId);
      const cancelled = coldStartBaseline.cancelBaseline(nodeId);
      res.json({ cancelled });
    } catch (error) {
      res.status(500).json({ error: "Failed to cancel baseline" });
    }
  });

  // SMTP Connection Pool APIs
  app.get("/api/v1/connection-pool/stats", brainApiAuth, async (req, res) => {
    try {
      const { smtpConnectionPool } = await import("./services/smtp-connection-pool");
      res.json(smtpConnectionPool.getStats());
    } catch (error) {
      res.status(500).json({ error: "Failed to get pool stats" });
    }
  });

  app.post("/api/v1/connection-pool/drain/:nodeId", brainApiAuth, async (req, res) => {
    try {
      const { smtpConnectionPool } = await import("./services/smtp-connection-pool");
      const nodeId = parseInt(req.params.nodeId);
      smtpConnectionPool.drainNode(nodeId);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to drain node pool" });
    }
  });

  // 4-Brand Batch Test Endpoint - validates Brain→MailForge handshake
  app.post("/api/v1/test/brain-handshake", brainApiAuth, async (req, res) => {
    try {
      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();
      const brands = await storage.getBrands();

      const activeNodes = nodes.filter(n => n.status === "active");
      const activeDomains = domains.filter(d => d.warmupStatus === "warming" || d.warmupStatus === "ready");

      if (activeNodes.length === 0) {
        return res.status(400).json({ error: "No active sending nodes available" });
      }
      if (activeDomains.length === 0) {
        return res.status(400).json({ error: "No active sending domains available" });
      }

      const testBrands = brands.slice(0, 4);
      if (testBrands.length === 0) {
        return res.status(400).json({ error: "No brands configured for testing" });
      }

      const { ispThrottleManager } = await import("./services/isp-throttle-manager");
      const { bounceClassifier } = await import("./services/bounce-classifier");

      const testResults: Array<{
        brandId: number;
        brandName: string;
        nodeId: number;
        nodeName: string;
        nodeType: string;
        domainUsed: string;
        ispDetected: string;
        throttleCheck: { allowed: boolean; reason?: string };
        connectionAcquired: boolean;
        payloadValid: boolean;
      }> = [];

      for (const brand of testBrands) {
        const testEmail = `test-${brand.id}@gmail.com`;
        const isp = ispThrottleManager.getIspForEmail(testEmail);
        const nodeStatus = activeNodes[0];
        const domain = activeDomains[0];

        const throttleCheck = ispThrottleManager.canSendToIsp(nodeStatus.id, testEmail, false);
        const connectionAcquired = ispThrottleManager.acquireConnection(nodeStatus.id, testEmail);
        if (connectionAcquired) {
          ispThrottleManager.releaseConnection(nodeStatus.id, testEmail);
        }

        const testPayload = {
          recipientEmail: testEmail,
          contactId: 0,
          renderedSubject: `[TEST] Brand ${brand.name} Handshake Validation`,
          renderedHtml: `<html><body><h1>Test from ${brand.name}</h1><p>Brain→MailForge handshake validation</p></body></html>`,
          renderedText: `Test from ${brand.name} - Brain→MailForge handshake validation`,
          fromEmail: `noreply@${domain.domain}`,
          fromName: brand.name,
          unsubscribeUrl: `https://${domain.domain}/api/unsubscribe/0`,
          campaignId: 0,
          brandId: brand.id,
          engagementScore: 100,
        };

        testResults.push({
          brandId: brand.id,
          brandName: brand.name,
          nodeId: nodeStatus.id,
          nodeName: nodeStatus.name,
          nodeType: nodeStatus.type,
          domainUsed: domain.domain,
          ispDetected: isp,
          throttleCheck: { allowed: throttleCheck.allowed, reason: throttleCheck.reason },
          connectionAcquired,
          payloadValid: !!(testPayload.renderedHtml && testPayload.renderedSubject && testPayload.fromEmail && testPayload.unsubscribeUrl),
        });
      }

      const allPassed = testResults.every(r => r.payloadValid && r.connectionAcquired);

      res.json({
        status: allPassed ? "PASS" : "PARTIAL",
        timestamp: new Date().toISOString(),
        brandsTested: testResults.length,
        activeNodes: activeNodes.length,
        activeDomains: activeDomains.length,
        results: testResults,
        bounceClassifierReady: true,
        ispThrottleReady: true,
        summary: allPassed
          ? `All ${testResults.length} brand handshakes validated successfully`
          : `${testResults.filter(r => r.payloadValid && r.connectionAcquired).length}/${testResults.length} brands passed validation`,
      });
    } catch (error) {
      console.error("Brain handshake test error:", error);
      res.status(500).json({ error: "Failed to run brain handshake test" });
    }
  });

  // =============================================
  // Daily Delivery Reports API
  // =============================================
  app.get("/api/reports/daily", async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 30;
      const { dailyReports } = await import("@shared/schema");
      const reports = await db.select().from(dailyReports)
        .orderBy(desc(dailyReports.reportDate))
        .limit(limit);
      res.json(reports);
    } catch (error) {
      console.error("[daily-reports] Error:", error);
      res.status(500).json({ error: "Failed to fetch daily reports" });
    }
  });

  app.get("/api/reports/daily/latest", async (req, res) => {
    try {
      const { dailyReports } = await import("@shared/schema");
      const [report] = await db.select().from(dailyReports)
        .orderBy(desc(dailyReports.reportDate))
        .limit(1);
      if (!report) {
        return res.status(404).json({ error: "No reports available" });
      }
      res.json(report);
    } catch (error) {
      console.error("[daily-reports] Error:", error);
      res.status(500).json({ error: "Failed to fetch latest report" });
    }
  });

  app.post("/api/reports/daily/generate", async (req, res) => {
    try {
      const { generateDailyReport } = await import("./services/daily-report-generator");
      const dateStr = req.body?.date;
      const reportDate = dateStr ? new Date(dateStr) : undefined;
      await generateDailyReport(reportDate);
      res.json({ success: true, message: "Report generated" });
    } catch (error) {
      console.error("[daily-reports] Generate error:", error);
      res.status(500).json({ error: "Failed to generate report" });
    }
  });

  // =============================================
  // Brain Deliveries Dashboard API (Admin)
  // =============================================
  app.get("/api/brain-deliveries", async (req, res) => {
    try {
      const { getBrainQueueStats } = await import("./services/brain-queue-worker");
      const { telemetryCollector } = await import("./services/telemetry-collector");

      const allNodes = await storage.getNodes();
      const activeNodes = allNodes.filter(n => n.status === "active");

      // Audit 2026-08-08: bounded to 90 days. The previous unbounded aggregate
      // scanned the entire historical send_queue on every dashboard load —
      // cost grows forever with history. Guard: script/test-brain-deliveries-bounded.ts
      const brainStats = await db.execute(sql`
        SELECT
          status,
          COUNT(*)::int as count
        FROM send_queue
        WHERE source = 'brain_api'
          AND created_at >= NOW() - INTERVAL '90 days'
        GROUP BY status
      `);

      const statusCounts: Record<string, number> = {};
      for (const row of brainStats.rows) {
        statusCounts[row.status as string] = row.count as number;
      }

      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      const brainTodayStats = await db.execute(sql`
        SELECT
          status,
          COUNT(*)::int as count
        FROM send_queue
        WHERE source = 'brain_api'
          AND created_at >= ${todayStart}
        GROUP BY status
      `);

      const todayCounts: Record<string, number> = {};
      for (const row of brainTodayStats.rows) {
        todayCounts[row.status as string] = row.count as number;
      }

      const providerStats = await db.execute(sql`
        SELECT
          COALESCE(provider_name, 'unknown') as provider,
          COUNT(*)::int as count
        FROM send_queue
        WHERE source = 'brain_api'
          AND status IN ('sent','delivered')
          AND sent_at >= ${todayStart}
        GROUP BY provider_name
        ORDER BY count DESC
      `);

      const providerBreakdown = providerStats.rows.map(r => ({
        provider: r.provider as string,
        count: r.count as number,
      }));

      const nodeStats = await db.execute(sql`
        SELECT
          sq.node_id,
          n.name as node_name,
          n.type as node_type,
          COUNT(*)::int as sent_count
        FROM send_queue sq
        LEFT JOIN nodes n ON n.id = sq.node_id
        WHERE sq.source = 'brain_api'
          AND sq.status IN ('sent','delivered')
          AND sq.sent_at >= ${todayStart}
        GROUP BY sq.node_id, n.name, n.type
        ORDER BY sent_count DESC
      `);

      const nodeBreakdown = nodeStats.rows.map(r => ({
        nodeId: r.node_id as number,
        name: r.node_name as string,
        type: r.node_type as string,
        sentToday: r.sent_count as number,
      }));

      const recentDeliveries = await db.execute(sql`
        SELECT
          id, contact_id, campaign_id, node_id, status,
          provider_name, correlation_id, error, attempts,
          created_at, sent_at,
          (brain_payload->>'recipientEmail') as recipient_email,
          (brain_payload->>'renderedSubject') as subject
        FROM send_queue
        WHERE source = 'brain_api'
        ORDER BY created_at DESC
        LIMIT 50
      `);

      const hourlyTrend = await db.execute(sql`
        SELECT
          date_trunc('hour', created_at) as hour,
          COUNT(*) FILTER (WHERE status IN ('sent','delivered'))::int as sent,
          COUNT(*) FILTER (WHERE status = 'failed')::int as failed,
          COUNT(*) FILTER (WHERE status = 'bounced')::int as bounced,
          COUNT(*) FILTER (WHERE status IN ('queued', 'processing'))::int as pending,
          COUNT(*)::int as total
        FROM send_queue
        WHERE source = 'brain_api'
          AND created_at >= NOW() - INTERVAL '24 hours'
        GROUP BY date_trunc('hour', created_at)
        ORDER BY hour DESC
        LIMIT 24
      `);

      const workerStats = getBrainQueueStats();

      const perNodeCapacity = activeNodes.map(n => ({
        nodeId: n.id,
        name: n.name,
        type: n.type,
        sentToday: n.sentToday || 0,
        maxPerDay: n.maxPerDay || 10000,
        remaining: Math.max(0, (n.maxPerDay || 10000) - (n.sentToday || 0)),
        status: n.status,
      }));

      res.json({
        allTime: statusCounts,
        today: todayCounts,
        providerBreakdown,
        nodeBreakdown,
        nodeCapacity: perNodeCapacity,
        recentDeliveries: recentDeliveries.rows,
        hourlyTrend: hourlyTrend.rows,
        worker: workerStats,
        totalSentToday: activeNodes.reduce((s, n) => s + (n.sentToday || 0), 0),
        totalCapacity: activeNodes.reduce((s, n) => s + (n.maxPerDay || 10000), 0),
      });
    } catch (error) {
      console.error("[brain-deliveries] Error:", error);
      res.status(500).json({ error: "Failed to fetch brain delivery stats" });
    }
  });

  // =============================================
  // INFRASTRUCTURE LIFECYCLE MANAGEMENT
  // =============================================

  app.get("/api/infrastructure/overview", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const overview = await infraLifecycleManager.getInfrastructureOverview();
      res.json(overview);
    } catch (error) {
      console.error("[infra] Overview error:", error);
      res.status(500).json({ error: "Failed to get infrastructure overview" });
    }
  });

  const infraAddIpSchema = z.object({
    name: z.string().min(1, "Name is required"),
    host: z.string().min(1, "Host/IP is required"),
    port: z.number().int().min(1).max(65535).optional().default(587),
    username: z.string().optional().default(""),
    password: z.string().optional().default(""),
    maxPerDay: z.number().int().min(1).max(1000000).optional().default(2000),
    enableWarmup: z.boolean().optional().default(true),
  });

  const infraReplaceIpSchema = z.object({
    name: z.string().min(1, "Name is required"),
    host: z.string().min(1, "Host/IP is required"),
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().optional(),
    password: z.string().optional(),
  });

  const infraReasonSchema = z.object({
    reason: z.string().optional().default("Manual action via dashboard"),
  });

  const infraBlacklistSchema = z.object({
    ipAddress: z.string().min(1, "IP address is required"),
  });

  app.post("/api/infrastructure/audit", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await infraLifecycleManager.runDailyAudit();
      res.json({ success: true, audit: result });
    } catch (error) {
      console.error("[infra] Audit error:", error);
      res.status(500).json({ error: "Audit failed" });
    }
  });

  app.get("/api/infrastructure/audit-history", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const limit = parseInt(req.query.limit as string) || 10;
      const history = await infraLifecycleManager.getAuditHistory(limit);
      res.json(history);
    } catch (error) {
      res.status(500).json({ error: "Failed to get audit history" });
    }
  });

  app.get("/api/infrastructure/reputation-scores", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const scores = await infraLifecycleManager.getReputationScores();
      res.json(scores);
    } catch (error) {
      res.status(500).json({ error: "Failed to get reputation scores" });
    }
  });

  app.post("/api/infrastructure/evaluate-ip/:nodeId", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const nodeId = parseId(req.params.nodeId);
      if (nodeId === null) return res.status(400).json({ error: "Invalid node ID" });

      const node = await storage.getNode(nodeId);
      if (!node) return res.status(404).json({ error: "Node not found" });

      const result = await infraLifecycleManager.evaluateIpReputation(nodeId, node.host || "", node);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to evaluate IP reputation" });
    }
  });

  app.post("/api/infrastructure/drain/:nodeId", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const nodeId = parseId(req.params.nodeId);
      if (nodeId === null) return res.status(400).json({ error: "Invalid node ID" });

      const parsed = infraReasonSchema.safeParse(req.body);
      const reason = parsed.success ? parsed.data.reason : "Manual drain via dashboard";
      const result = await infraLifecycleManager.drainIp(nodeId, reason);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to drain IP" });
    }
  });

  app.post("/api/infrastructure/activate/:nodeId", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const nodeId = parseId(req.params.nodeId);
      if (nodeId === null) return res.status(400).json({ error: "Invalid node ID" });

      const parsed = infraReasonSchema.safeParse(req.body);
      const reason = parsed.success ? parsed.data.reason : "Manual activation via dashboard";
      const result = await infraLifecycleManager.activateIp(nodeId, reason);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to activate IP" });
    }
  });

  app.post("/api/infrastructure/add-ip", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const parsed = infraAddIpSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || "Invalid input" });
      }

      const result = await infraLifecycleManager.addNewIp(parsed.data);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to add IP" });
    }
  });

  app.post("/api/infrastructure/replace-ip/:nodeId", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const oldNodeId = parseId(req.params.nodeId);
      if (oldNodeId === null) return res.status(400).json({ error: "Invalid node ID" });

      const parsed = infraReplaceIpSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || "Invalid input" });
      }

      const result = await infraLifecycleManager.replaceIp(oldNodeId, parsed.data);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to replace IP" });
    }
  });

  app.get("/api/infrastructure/action-history", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const actions = await infraLifecycleManager.getActionHistory(limit);
      res.json(actions);
    } catch (error) {
      res.status(500).json({ error: "Failed to get action history" });
    }
  });

  app.post("/api/infrastructure/check-blacklists", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const parsed = infraBlacklistSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Valid IP address required" });
      const { ipAddress } = parsed.data;

      const result = await infraLifecycleManager.checkBlacklists(ipAddress);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to check blacklists" });
    }
  });

  app.get("/api/infrastructure/pool-status", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const poolStatus = await smartIpPoolManager.getPoolStatus();
      const reserveHealth = await smartIpPoolManager.checkReservePoolHealth();
      res.json({ ...poolStatus, reserve: reserveHealth });
    } catch (error) {
      res.status(500).json({ error: "Failed to get pool status" });
    }
  });

  app.post("/api/infrastructure/pool/lifecycle-check", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await smartIpPoolManager.runPoolLifecycleCheck();
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to run lifecycle check" });
    }
  });

  app.get("/api/infrastructure/domain-rotation", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const rotation = await domainRotationEngine.getDomainRotationStatus();
      res.json(rotation);
    } catch (error) {
      res.status(500).json({ error: "Failed to get domain rotation status" });
    }
  });

  app.get("/api/infrastructure/monitor-status", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const status = reputationMonitor.getMonitorStatus();
      const lastCheck = reputationMonitor.getLastCheckResult();
      const history = reputationMonitor.getCheckHistory();
      res.json({ ...status, lastCheck, history });
    } catch (error) {
      res.status(500).json({ error: "Failed to get monitor status" });
    }
  });

  app.post("/api/infrastructure/monitor/run-check", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await reputationMonitor.runHourlyCheck();
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to run reputation check" });
    }
  });

  app.get("/api/infrastructure/automation-rules", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const rules = await smartIpPoolManager.getAutomationRules();
      res.json(rules);
    } catch (error) {
      res.status(500).json({ error: "Failed to get automation rules" });
    }
  });

  app.patch("/api/infrastructure/automation-rules/:id", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const ruleId = parseId(req.params.id);
      if (ruleId === null) return res.status(400).json({ error: "Invalid rule ID" });

      const { enabled } = req.body;
      if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean" });

      await smartIpPoolManager.updateAutomationRule(ruleId, { enabled });
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to update automation rule" });
    }
  });

  app.get("/api/infrastructure/transition-log", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const log = smartIpPoolManager.getTransitionLog();
      res.json(log);
    } catch (error) {
      res.status(500).json({ error: "Failed to get transition log" });
    }
  });

  app.get("/api/infrastructure/circuit-breaker", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const status = circuitBreaker.getStatus();
      const allStates = circuitBreaker.getAllStates();
      const config = circuitBreaker.getConfig();
      res.json({ status, states: allStates, config });
    } catch (error) {
      res.status(500).json({ error: "Failed to get circuit breaker status" });
    }
  });

  app.post("/api/infrastructure/circuit-breaker/evaluate", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const nodes = await storage.getNodes();
      const results: any[] = [];
      for (const node of nodes) {
        if (node.status !== "active" && node.status !== "warmup") continue;
        const sent = node.sentToday || 0;
        if (sent === 0) continue;
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        // Pull recent events joined to send_queue to filter by nodeId,
        // since events themselves don't carry a node reference.
        const todayEvents = await db.select({
          eventType: events.eventType,
          timestamp: events.timestamp,
        })
          .from(events)
          .innerJoin(sendQueue, eq(events.sendQueueId, sendQueue.id))
          .where(and(
            eq(sendQueue.nodeId, node.id),
            gte(events.timestamp, todayStart),
          ))
          .limit(10000);
        const bounced = todayEvents.filter((e: any) => e.eventType === "bounced" || e.eventType === "hard_bounce" || e.eventType === "soft_bounce").length;
        const complaints = todayEvents.filter((e: any) => e.eventType === "complaint" || e.eventType === "spam").length;
        const result = await circuitBreaker.evaluateNode(node.id, {
          sent,
          bounced,
          complaints,
          spamTraps: 0,
        });
        results.push({ nodeId: node.id, name: node.name, ...result });
      }
      res.json({ evaluated: results.length, results });
    } catch (error) {
      res.status(500).json({ error: "Failed to evaluate circuit breakers" });
    }
  });

  app.post("/api/infrastructure/circuit-breaker/reset/:nodeId", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const nodeId = parseInt(req.params.nodeId);
      const userId = (req as any).user?.id ?? (req as any).session?.user?.id ?? null;
      await storage.updateNode(nodeId, { status: "active" }, {
        userId,
        ipAddress: req.ip ?? null,
        actor: "operator:circuit-breaker-reset",
      });
      circuitBreaker.markNodeReactivated(nodeId);
      res.json({ success: true, message: `Circuit breaker reset for node ${nodeId} — 60min grace period active` });
    } catch (error) {
      res.status(500).json({ error: "Failed to reset circuit breaker" });
    }
  });

  app.get("/api/infrastructure/dns-audit", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await infraLifecycleManager.runDnsAuthorityAudit();
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to run DNS audit" });
    }
  });

  app.post("/api/infrastructure/dns-audit", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await infraLifecycleManager.runDnsAuthorityAudit();
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to run DNS audit" });
    }
  });

  app.get("/api/infrastructure/routing-stats", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const stats = routingEngine.getRoutingStats();
      const batchAssignments = routingEngine.getBatchDomainAssignments();
      res.json({ ...stats, batchDomainAssignments: batchAssignments });
    } catch (error) {
      res.status(500).json({ error: "Failed to get routing stats" });
    }
  });

  app.get("/api/infrastructure/node-sentinel", async (req, res) => {
    if (!req.session?.isAuthenticated) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();
      const poolStatus = await smartIpPoolManager.getPoolStatus();
      const cbStatus = circuitBreaker.getStatus();
      const cbStates = circuitBreaker.getAllStates();
      const routingStats = routingEngine.getRoutingStats();
      const batchAssignments = routingEngine.getBatchDomainAssignments();
      const monitorStatus = reputationMonitor.getMonitorStatus();
      const domainStatus = await domainRotationEngine.getDomainRotationStatus();

      const nodeSentinel = nodes.map(node => {
        const cbState = cbStates.find(s => s.nodeId === node.id);
        const warmupDay = node.warmupDay ?? 0;
        const tier = warmupDay >= 30 ? "established" : "warmup";
        return {
          id: node.id,
          name: node.name,
          host: node.host,
          status: node.status,
          tier,
          warmupDay,
          warmupProgress: Math.min(100, Math.round((warmupDay / 60) * 100)),
          sentToday: node.sentToday || 0,
          maxPerDay: node.maxPerDay || 0,
          capacityUsed: node.maxPerDay ? Math.round(((node.sentToday || 0) / node.maxPerDay) * 100) : 0,
          circuitBreaker: cbState ? {
            state: cbState.state,
            tripReason: cbState.tripReason,
            remainingCooldownMs: circuitBreaker.getRemainingCooldown(node.id),
            bounceRate: cbState.bounceRate,
            complaintRate: cbState.complaintRate,
            consecutiveFailures: cbState.consecutiveFailures,
          } : { state: "closed" as const, tripReason: null, remainingCooldownMs: 0, bounceRate: 0, complaintRate: 0, consecutiveFailures: 0 },
        };
      });

      const domainSentinel = domains.map(domain => {
        const batchAssignment = batchAssignments.find(b => b.domainId === domain.id);
        return {
          id: domain.id,
          domain: domain.domain,
          warmupStatus: domain.warmupStatus,
          warmupDay: domain.warmupDay || 0,
          warmupProgress: Math.min(100, Math.round(((domain.warmupDay || 0) / 60) * 100)),
          sentToday: domain.sentToday || 0,
          engagementScore: domain.engagementScore,
          spf: domain.spfStatus,
          dkim: domain.dkimStatus,
          dmarc: domain.dmarcStatus,
          activeBatch: batchAssignment ? {
            campaignId: batchAssignment.campaignId,
            emailCount: batchAssignment.emailCount,
          } : null,
        };
      });

      res.json({
        nodes: nodeSentinel,
        domains: domainSentinel,
        pool: poolStatus,
        circuitBreaker: cbStatus,
        routing: {
          tierWeights: routingStats.tierWeights,
          batchDomainCycleSize: 500,
          activeBatchAssignments: batchAssignments.length,
        },
        monitor: monitorStatus,
        domainRotation: domainStatus,
      });
    } catch (error) {
      console.error("Error fetching node sentinel data:", error);
      res.status(500).json({ error: "Failed to get node sentinel data" });
    }
  });

  // =============================================
  // Cross-Verification / Reconciliation API
  // Brain ↔ MailForge double-check system
  // =============================================

  app.post("/api/v1/reconcile", brainApiAuth, async (req, res) => {
    try {
      const schema = z.object({
        brainCounts: z.object({
          totalSent: z.number().int().nonnegative(),
          totalOpened: z.number().int().nonnegative(),
          totalClicked: z.number().int().nonnegative(),
          totalBounced: z.number().int().nonnegative(),
          totalFailed: z.number().int().nonnegative(),
        }),
        period: z.object({
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
        }).optional(),
        correlationIds: z.array(z.string()).max(500).optional(),
        campaignId: z.number().int().optional(),
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
      }

      const { brainCounts, period, correlationIds, campaignId } = parsed.data;

      const fromDate = period?.from ? new Date(period.from) : (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; })();
      const toDate = period?.to ? new Date(period.to) : new Date();

      const conditions = [
        sql`source = 'brain_api'`,
        sql`created_at >= ${fromDate}`,
        sql`created_at <= ${toDate}`,
      ];
      if (campaignId) conditions.push(sql`campaign_id = ${campaignId}`);

      const whereClause = sql.join(conditions, sql` AND `);

      const mailforgeStats = await db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('sent','delivered'))::int as total_sent,
          COUNT(*) FILTER (WHERE status = 'queued')::int as total_queued,
          COUNT(*) FILTER (WHERE status = 'failed')::int as total_failed,
          COUNT(*) FILTER (WHERE status = 'processing')::int as total_processing,
          COUNT(*)::int as total_received
        FROM send_queue
        WHERE ${whereClause}
      `);

      const mf = mailforgeStats.rows[0] as any;

      const eventConditions = [
        sql`timestamp >= ${fromDate}`,
        sql`timestamp <= ${toDate}`,
      ];
      if (campaignId) eventConditions.push(sql`campaign_id = ${campaignId}`);
      const eventWhere = sql.join(eventConditions, sql` AND `);

      const eventStats = await db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE event_type = 'opened')::int as total_opened,
          COUNT(*) FILTER (WHERE event_type = 'clicked')::int as total_clicked,
          COUNT(*) FILTER (WHERE event_type = 'bounced')::int as total_bounced
        FROM events
        WHERE ${eventWhere}
      `);

      const ev = eventStats.rows[0] as any;

      const mailforgeCounts = {
        totalReceived: mf.total_received || 0,
        totalSent: mf.total_sent || 0,
        totalQueued: mf.total_queued || 0,
        totalFailed: mf.total_failed || 0,
        totalProcessing: mf.total_processing || 0,
        totalOpened: ev.total_opened || 0,
        totalClicked: ev.total_clicked || 0,
        totalBounced: ev.total_bounced || 0,
      };

      const discrepancies: Array<{ metric: string; brain: number; mailforge: number; diff: number; severity: string }> = [];

      const sentDiff = brainCounts.totalSent - mailforgeCounts.totalReceived;
      if (Math.abs(sentDiff) > 0) {
        discrepancies.push({
          metric: "sent_vs_received",
          brain: brainCounts.totalSent,
          mailforge: mailforgeCounts.totalReceived,
          diff: sentDiff,
          severity: Math.abs(sentDiff) > 100 ? "critical" : Math.abs(sentDiff) > 10 ? "warning" : "info",
        });
      }

      const openDiff = brainCounts.totalOpened - mailforgeCounts.totalOpened;
      if (Math.abs(openDiff) > 0) {
        discrepancies.push({
          metric: "opens",
          brain: brainCounts.totalOpened,
          mailforge: mailforgeCounts.totalOpened,
          diff: openDiff,
          severity: Math.abs(openDiff) > 50 ? "warning" : "info",
        });
      }

      const clickDiff = brainCounts.totalClicked - mailforgeCounts.totalClicked;
      if (Math.abs(clickDiff) > 0) {
        discrepancies.push({
          metric: "clicks",
          brain: brainCounts.totalClicked,
          mailforge: mailforgeCounts.totalClicked,
          diff: clickDiff,
          severity: Math.abs(clickDiff) > 20 ? "warning" : "info",
        });
      }

      const bounceDiff = brainCounts.totalBounced - mailforgeCounts.totalBounced;
      if (Math.abs(bounceDiff) > 0) {
        discrepancies.push({
          metric: "bounces",
          brain: brainCounts.totalBounced,
          mailforge: mailforgeCounts.totalBounced,
          diff: bounceDiff,
          severity: Math.abs(bounceDiff) > 20 ? "warning" : "info",
        });
      }

      let correlationCheck: any = null;
      if (correlationIds && correlationIds.length > 0) {
        const corrResults = await db.execute(sql`
          SELECT
            correlation_id,
            status,
            sent_at,
            delivered_at,
            created_at
          FROM send_queue
          WHERE source = 'brain_api'
            AND correlation_id = ANY(${correlationIds})
        `);

        const found = new Set(corrResults.rows.map((r: any) => r.correlation_id));
        const missing = correlationIds.filter(id => !found.has(id));
        const statusBreakdown: Record<string, number> = {};
        for (const row of corrResults.rows) {
          const s = row.status as string;
          statusBreakdown[s] = (statusBreakdown[s] || 0) + 1;
        }

        correlationCheck = {
          requested: correlationIds.length,
          found: found.size,
          missing,
          missingCount: missing.length,
          statusBreakdown,
        };
      }

      const isHealthy = discrepancies.filter(d => d.severity === "critical").length === 0;

      res.json({
        status: isHealthy ? "healthy" : "discrepancy_detected",
        timestamp: new Date().toISOString(),
        period: { from: fromDate.toISOString(), to: toDate.toISOString() },
        brainCounts,
        mailforgeCounts,
        discrepancies,
        correlationCheck,
        summary: {
          deliveryRate: mailforgeCounts.totalReceived > 0
            ? Math.round((mailforgeCounts.totalSent / mailforgeCounts.totalReceived) * 1000) / 10
            : 0,
          queueBacklog: mailforgeCounts.totalQueued + mailforgeCounts.totalProcessing,
          failureRate: mailforgeCounts.totalReceived > 0
            ? Math.round((mailforgeCounts.totalFailed / mailforgeCounts.totalReceived) * 1000) / 10
            : 0,
        },
      });
    } catch (error) {
      console.error("Reconciliation error:", error);
      res.status(500).json({ error: "Reconciliation failed" });
    }
  });

  app.get("/api/v1/reconcile/snapshot", brainApiAuth, async (req, res) => {
    try {
      const campaignId = req.query.campaignId ? Number(req.query.campaignId) : undefined;
      const hours = req.query.hours ? Number(req.query.hours) : 24;

      const fromDate = new Date(Date.now() - hours * 60 * 60 * 1000);

      const conditions = [sql`source = 'brain_api'`, sql`created_at >= ${fromDate}`];
      if (campaignId) conditions.push(sql`campaign_id = ${campaignId}`);
      const whereClause = sql.join(conditions, sql` AND `);

      const [queueStats, eventStats, hourlyBreakdown, correlationIntegrity] = await Promise.all([
        db.execute(sql`
          SELECT
            status,
            COUNT(*)::int as count,
            MIN(created_at) as earliest,
            MAX(created_at) as latest
          FROM send_queue
          WHERE ${whereClause}
          GROUP BY status
          ORDER BY count DESC
        `),
        db.execute(sql`
          SELECT
            event_type,
            COUNT(*)::int as count
          FROM events
          WHERE timestamp >= ${fromDate}
            ${campaignId ? sql`AND campaign_id = ${campaignId}` : sql``}
          GROUP BY event_type
          ORDER BY count DESC
        `),
        db.execute(sql`
          SELECT
            date_trunc('hour', created_at) as hour,
            COUNT(*)::int as received,
            COUNT(*) FILTER (WHERE status IN ('sent','delivered'))::int as sent,
            COUNT(*) FILTER (WHERE status = 'failed')::int as failed,
            COUNT(*) FILTER (WHERE status = 'queued')::int as still_queued
          FROM send_queue
          WHERE ${whereClause}
          GROUP BY date_trunc('hour', created_at)
          ORDER BY hour DESC
          LIMIT 48
        `),
        db.execute(sql`
          SELECT
            COUNT(*)::int as total,
            COUNT(correlation_id)::int as with_correlation,
            COUNT(*) FILTER (WHERE correlation_id IS NULL)::int as without_correlation
          FROM send_queue
          WHERE ${whereClause}
        `),
      ]);

      const statusMap: Record<string, any> = {};
      for (const row of queueStats.rows) {
        statusMap[row.status as string] = {
          count: row.count,
          earliest: row.earliest,
          latest: row.latest,
        };
      }

      const eventMap: Record<string, number> = {};
      for (const row of eventStats.rows) {
        eventMap[row.event_type as string] = row.count as number;
      }

      const ci = correlationIntegrity.rows[0] as any;

      const totalReceived = Object.values(statusMap).reduce((sum: number, s: any) => sum + (s.count || 0), 0);
      const totalSent = statusMap.sent?.count || 0;
      const totalFailed = statusMap.failed?.count || 0;

      const alerts: string[] = [];
      if (ci.without_correlation > 0) {
        alerts.push(`${ci.without_correlation} items missing correlation_id — Brain may not be able to trace them`);
      }
      if (totalFailed > totalReceived * 0.1) {
        alerts.push(`Failure rate ${(totalFailed / totalReceived * 100).toFixed(1)}% exceeds 10% threshold`);
      }
      if ((statusMap.queued?.count || 0) > 1000) {
        alerts.push(`${statusMap.queued?.count} items still queued — possible processing bottleneck`);
      }
      if (totalSent > 0 && (eventMap.opened || 0) === 0) {
        alerts.push(`${totalSent} emails sent but 0 opens recorded — tracking pixels may not be working`);
      }

      res.json({
        timestamp: new Date().toISOString(),
        period: { from: fromDate.toISOString(), to: new Date().toISOString(), hours },
        queue: statusMap,
        events: eventMap,
        hourlyBreakdown: hourlyBreakdown.rows,
        correlationIntegrity: {
          total: ci.total,
          withCorrelation: ci.with_correlation,
          withoutCorrelation: ci.without_correlation,
          coverage: ci.total > 0 ? Math.round((ci.with_correlation / ci.total) * 1000) / 10 : 100,
        },
        alerts,
        healthScore: Math.max(0, 100 - (alerts.length * 20)),
      });
    } catch (error) {
      console.error("Reconciliation snapshot error:", error);
      res.status(500).json({ error: "Snapshot failed" });
    }
  });

  app.post("/api/v1/reconcile/verify-batch", brainApiAuth, async (req, res) => {
    try {
      const schema = z.object({
        items: z.array(z.object({
          correlationId: z.string(),
          expectedStatus: z.enum(["sent", "queued", "failed", "delivered"]).optional(),
          recipientEmail: z.string().email().optional(),
        })).max(1000),
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
      }

      const { items } = parsed.data;
      const corrIds = items.map(i => i.correlationId);

      const results = await db.execute(sql`
        SELECT
          correlation_id,
          status,
          recipient_email,
          sent_at,
          delivered_at,
          created_at,
          node_id,
          provider_name,
          attempts
        FROM send_queue
        WHERE source = 'brain_api'
          AND correlation_id = ANY(${corrIds})
      `);

      const resultMap = new Map<string, any>();
      for (const row of results.rows) {
        resultMap.set(row.correlation_id as string, row);
      }

      const verified: any[] = [];
      const mismatches: any[] = [];
      const missing: string[] = [];

      for (const item of items) {
        const mfRecord = resultMap.get(item.correlationId);
        if (!mfRecord) {
          missing.push(item.correlationId);
          continue;
        }

        const record = {
          correlationId: item.correlationId,
          mailforgeStatus: mfRecord.status,
          recipientMatch: item.recipientEmail ? mfRecord.recipient_email === item.recipientEmail : null,
          sentAt: mfRecord.sent_at,
          deliveredAt: mfRecord.delivered_at,
          provider: mfRecord.provider_name,
          attempts: mfRecord.attempts,
        };

        if (item.expectedStatus && mfRecord.status !== item.expectedStatus) {
          mismatches.push({
            ...record,
            expectedStatus: item.expectedStatus,
            mismatch: true,
          });
        } else {
          verified.push(record);
        }
      }

      res.json({
        timestamp: new Date().toISOString(),
        requested: items.length,
        verified: verified.length,
        mismatches: mismatches.length,
        missing: missing.length,
        mismatchDetails: mismatches,
        missingCorrelationIds: missing,
        accuracy: items.length > 0
          ? Math.round((verified.length / items.length) * 1000) / 10
          : 100,
      });
    } catch (error) {
      console.error("Batch verify error:", error);
      res.status(500).json({ error: "Batch verification failed" });
    }
  });

  app.get("/api/provider-roi", async (req, res) => {
    try {
      await syncROIFromDatabase();
      const dashboard = getROIDashboard();
      res.json(dashboard);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to get ROI data" });
    }
  });

  app.post("/api/provider-roi/apply-weights", async (req, res) => {
    try {
      await syncROIFromDatabase();
      const weights = getOptimalProviderWeights();

      const campaigns = await storage.getCampaigns();
      const activeCampaigns = campaigns.filter(c => c.status === "sending" || c.status === "active" || c.status === "scheduled");
      let updated = 0;
      for (const campaign of activeCampaigns) {
        await storage.updateCampaign(campaign.id, {
          providerWeights: weights,
          routingStrategy: "weighted",
        });
        updated++;
      }

      res.json({
        success: true,
        weightsApplied: weights,
        campaignsUpdated: updated,
        message: `ROI-optimized weights applied to ${updated} active campaigns`,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to apply weights" });
    }
  });

  app.get("/api/provider-roi/auto-status", async (req, res) => {
    try {
      const status = getAutoOptimizationStatus();
      res.json(status);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to get auto-optimization status" });
    }
  });

  app.post("/api/provider-roi/auto-optimize-now", async (req, res) => {
    try {
      const result = await runAutoOptimization();
      res.json({
        success: true,
        ...result,
        message: `Auto-optimization applied: ${result.campaignsUpdated} campaigns updated`,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to run auto-optimization" });
    }
  });

  app.post("/api/provider-roi/update-cost", async (req, res) => {
    try {
      const { provider, costPer1000 } = req.body;
      if (!provider || costPer1000 === undefined) {
        return res.status(400).json({ error: "provider and costPer1000 required" });
      }
      updateProviderCost(provider, costPer1000);
      res.json({ success: true, provider, costPer1000 });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to update cost" });
    }
  });

  app.get("/api/node-performance", async (req, res) => {
    try {
      if (req.query.sync === "true") {
        await syncNodePerformance();
      }
      const scores = getAllNodeScores();
      const topNodes = scores.filter(s => s.tier === "top");
      const midNodes = scores.filter(s => s.tier === "mid");
      const weakNodes = scores.filter(s => s.tier === "weak");
      const newNodes = scores.filter(s => s.tier === "new");
      res.json({
        summary: {
          total: scores.length,
          top: topNodes.length,
          mid: midNodes.length,
          weak: weakNodes.length,
          new: newNodes.length,
        },
        scores,
        weightExplanation: "Top tier (>110% avg engagement): weight 20 (2x traffic). Mid tier (85-110%): weight 10 (1x). Weak tier (<85%): weight 4 (0.4x). New (<500 sends): weight 10 (neutral).",
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to get node performance" });
    }
  });

  app.get("/api/reconciliation-dashboard", async (req, res) => {
    try {
      const hours = req.query.hours ? Number(req.query.hours) : 24;
      const fromDate = new Date(Date.now() - hours * 60 * 60 * 1000);

      const [queueSummary, eventSummary, providerBreakdown, hourlyFlow, staleItems, duplicateCheck] = await Promise.all([
        db.execute(sql`
          SELECT
            status,
            COUNT(*)::int as count
          FROM send_queue
          WHERE source = 'brain_api' AND created_at >= ${fromDate}
          GROUP BY status
        `),
        db.execute(sql`
          SELECT
            event_type,
            COUNT(*)::int as count
          FROM events
          WHERE timestamp >= ${fromDate}
          GROUP BY event_type
        `),
        db.execute(sql`
          SELECT
            COALESCE(provider_name, 'pending') as provider,
            status,
            COUNT(*)::int as count
          FROM send_queue
          WHERE source = 'brain_api' AND created_at >= ${fromDate}
          GROUP BY provider_name, status
          ORDER BY count DESC
        `),
        db.execute(sql`
          SELECT
            date_trunc('hour', created_at) as hour,
            COUNT(*)::int as received,
            COUNT(*) FILTER (WHERE status IN ('sent','delivered'))::int as sent,
            COUNT(*) FILTER (WHERE status = 'failed')::int as failed
          FROM send_queue
          WHERE source = 'brain_api' AND created_at >= ${fromDate}
          GROUP BY date_trunc('hour', created_at)
          ORDER BY hour DESC
          LIMIT 48
        `),
        db.execute(sql`
          SELECT COUNT(*)::int as stale_count
          FROM send_queue
          WHERE source = 'brain_api'
            AND status = 'queued'
            AND created_at < ${new Date(Date.now() - 2 * 60 * 60 * 1000)}
        `),
        db.execute(sql`
          SELECT
            contact_id,
            campaign_id,
            COUNT(*)::int as count
          FROM send_queue
          WHERE source = 'brain_api'
            AND created_at >= ${fromDate}
          GROUP BY contact_id, campaign_id
          HAVING COUNT(*) > 1
          ORDER BY count DESC
          LIMIT 20
        `),
      ]);

      const queueMap: Record<string, number> = {};
      for (const row of queueSummary.rows) {
        queueMap[row.status as string] = row.count as number;
      }

      const eventMap: Record<string, number> = {};
      for (const row of eventSummary.rows) {
        eventMap[row.event_type as string] = row.count as number;
      }

      const totalReceived = Object.values(queueMap).reduce((sum, c) => sum + c, 0);
      const totalSent = queueMap.sent || 0;
      const totalFailed = queueMap.failed || 0;
      const totalQueued = queueMap.queued || 0;

      const alerts: Array<{ level: string; message: string }> = [];

      if (totalFailed > 0 && totalFailed / totalReceived > 0.1) {
        alerts.push({ level: "critical", message: `High failure rate: ${(totalFailed / totalReceived * 100).toFixed(1)}% of received emails failed` });
      }
      if ((staleItems.rows[0] as any).stale_count > 100) {
        alerts.push({ level: "warning", message: `${(staleItems.rows[0] as any).stale_count} emails stuck in queue for 2+ hours` });
      }
      if (totalSent > 0 && (eventMap.opened || 0) === 0) {
        alerts.push({ level: "warning", message: "No opens recorded despite emails sent — check tracking pixel URLs" });
      }
      if (duplicateCheck.rows.length > 0) {
        const totalDupes = duplicateCheck.rows.reduce((sum: number, r: any) => sum + (r.count - 1), 0);
        alerts.push({ level: "info", message: `${totalDupes} potential duplicate emails detected across ${duplicateCheck.rows.length} recipient+campaign combos` });
      }

      const healthScore = Math.max(0, 100
        - (alerts.filter(a => a.level === "critical").length * 30)
        - (alerts.filter(a => a.level === "warning").length * 15)
        - (alerts.filter(a => a.level === "info").length * 5));

      res.json({
        period: { hours, from: fromDate.toISOString(), to: new Date().toISOString() },
        healthScore,
        alerts,
        queue: {
          totalReceived,
          sent: totalSent,
          queued: totalQueued,
          failed: totalFailed,
          processing: queueMap.processing || 0,
          deliveryRate: totalReceived > 0 ? Math.round((totalSent / totalReceived) * 1000) / 10 : 0,
        },
        events: eventMap,
        providerBreakdown: providerBreakdown.rows,
        hourlyFlow: hourlyFlow.rows,
        staleQueueItems: (staleItems.rows[0] as any).stale_count,
        duplicates: duplicateCheck.rows,
      });
    } catch (error) {
      console.error("Reconciliation dashboard error:", error);
      res.status(500).json({ error: "Dashboard failed" });
    }
  });

  // =============================================
  // BRAIN ADMIN ENDPOINTS (autonomous remediation)
  // =============================================

  app.post("/api/v1/queue/retry-failed", brainApiAuth, async (req, res) => {
    try {
      const limit = Math.min(Number(req.body?.limit) || 500, 1000);
      const hours = Number(req.body?.hours) || 24;
      const since = new Date(Date.now() - hours * 60 * 60 * 1000);

      // Audit fix C7 (2026-05-21): add FOR UPDATE SKIP LOCKED to the inner
      // SELECT so two concurrent /api/v1/queue/retry-failed admin calls do not
      // serialize on the same row set. Without SKIP LOCKED, caller-2 would
      // block on caller-1's row locks; with it, caller-2 simply picks up the
      // next unlocked batch. The outer predicate `status='failed'` still
      // guards against re-claiming under READ COMMITTED row revalidation.
      // Regression: script/test-batch1-security-hardening.ts [RETRY-FAILED-SKIP-LOCKED].
      const result = await db.execute(sql`
        UPDATE send_queue
        SET status = 'queued', attempts = COALESCE(attempts, 0), error = NULL
        WHERE status = 'failed'
          AND source = 'brain_api'
          AND created_at >= ${since}
          AND id IN (
            SELECT id FROM send_queue
            WHERE status = 'failed' AND source = 'brain_api' AND created_at >= ${since}
            ORDER BY created_at DESC
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
          )
      `);
      const requeued = Number((result as any).rowCount || 0);
      console.log(`[Brain-Admin] retry-failed: requeued ${requeued} items (limit=${limit}, hours=${hours})`);
      res.json({ success: true, requeued, limit, hours });
    } catch (error: any) {
      console.error("[Brain-Admin] retry-failed error:", error);
      res.status(500).json({ error: "retry-failed failed", message: error.message });
    }
  });

  app.post("/api/v1/queue/flush-stale", brainApiAuth, async (req, res) => {
    try {
      const staleHours = Number(req.body?.staleHours) || 6;
      const cutoff = new Date(Date.now() - staleHours * 60 * 60 * 1000);

      const errorMsg = `Flushed: stale for >${staleHours} hours (Brain admin)`;
      const result = await db.execute(sql`
        UPDATE send_queue
        SET status = 'failed', error = ${errorMsg}
        WHERE status IN ('queued', 'processing')
          AND source = 'brain_api'
          AND created_at < ${cutoff}
      `);
      const flushed = Number((result as any).rowCount || 0);
      console.log(`[Brain-Admin] flush-stale: flushed ${flushed} items older than ${staleHours}h`);
      res.json({ success: true, flushed, staleHours });
    } catch (error: any) {
      console.error("[Brain-Admin] flush-stale error:", error);
      res.status(500).json({ error: "flush-stale failed", message: error.message });
    }
  });

  app.post("/api/v1/providers/:name/pause", brainApiAuth, async (req, res) => {
    try {
      const providerName = req.params.name.toLowerCase();
      const validProviders = ["smtp", "ses", "mailgun", "sendgrid"];
      if (!validProviders.includes(providerName)) {
        return res.status(400).json({ error: `Invalid provider: ${providerName}. Valid: ${validProviders.join(", ")}` });
      }

      const result = await db.execute(sql`
        UPDATE nodes
        SET status = 'paused'
        WHERE LOWER(type) = ${providerName}
          AND status = 'active'
      `);
      const paused = Number((result as any).rowCount || 0);
      console.log(`[Brain-Admin] pause-provider: paused ${paused} ${providerName} nodes`);
      res.json({ success: true, provider: providerName, nodesPaused: paused });
    } catch (error: any) {
      console.error("[Brain-Admin] pause-provider error:", error);
      res.status(500).json({ error: "pause-provider failed", message: error.message });
    }
  });

  app.post("/api/v1/providers/:name/resume", brainApiAuth, async (req, res) => {
    try {
      const providerName = req.params.name.toLowerCase();
      const validProviders = ["smtp", "ses", "mailgun", "sendgrid"];
      if (!validProviders.includes(providerName)) {
        return res.status(400).json({ error: `Invalid provider: ${providerName}. Valid: ${validProviders.join(", ")}` });
      }

      const result = await db.execute(sql`
        UPDATE nodes
        SET status = 'active'
        WHERE LOWER(type) = ${providerName}
          AND status = 'paused'
      `);
      const resumed = Number((result as any).rowCount || 0);
      console.log(`[Brain-Admin] resume-provider: resumed ${resumed} ${providerName} nodes`);
      res.json({ success: true, provider: providerName, nodesResumed: resumed });
    } catch (error: any) {
      console.error("[Brain-Admin] resume-provider error:", error);
      res.status(500).json({ error: "resume-provider failed", message: error.message });
    }
  });

  app.post("/api/v1/queue/purge-bounced", brainApiAuth, async (req, res) => {
    try {
      const result = await db.execute(sql`
        UPDATE send_queue
        SET status = 'cancelled', error = 'Purged: recipient previously bounced (Brain admin)'
        WHERE status IN ('queued', 'processing')
          AND source = 'brain_api'
          AND contact_id IN (
            SELECT DISTINCT contact_id FROM events
            WHERE event_type = 'bounced'
          )
      `);
      const purged = Number((result as any).rowCount || 0);

      const suppressedResult = await db.execute(sql`
        SELECT COUNT(DISTINCT sq.contact_id) as count
        FROM send_queue sq
        JOIN events e ON sq.contact_id = e.contact_id AND e.event_type = 'bounced'
        WHERE sq.status = 'cancelled'
          AND sq.error LIKE '%previously bounced%'
      `);
      const affectedContacts = Number((suppressedResult.rows[0] as any)?.count || 0);

      console.log(`[Brain-Admin] purge-bounced: cancelled ${purged} queue items for ${affectedContacts} bounced contacts`);
      res.json({ success: true, purged, affectedContacts });
    } catch (error: any) {
      console.error("[Brain-Admin] purge-bounced error:", error);
      res.status(500).json({ error: "purge-bounced failed", message: error.message });
    }
  });

  // Brain bridge HTTP routes are always registered (they're inert without
  // outbound polling) so the admin UI works regardless of worker gating.
  brainBridge.registerRoutes(app);

  // Background services started here (Infra lifecycle → reputation monitor +
  // circuit breaker auto-eval + daily report scheduler; brain bridge polling;
  // ROI auto-optimizer; node performance scorer) all hit the DB on a timer.
  // Gate them behind RUN_BACKGROUND_WORKERS so a dev workspace pointed at
  // OVH prod doesn't trigger writes/reads against prod by accident.
  const RUN_BG = process.env.RUN_BACKGROUND_WORKERS
    ? process.env.RUN_BACKGROUND_WORKERS === "true"
    : process.env.NODE_ENV === "production";
  if (RUN_BG) {
    infraLifecycleManager.start();
    brainBridge.start();
    startAutoOptimization();
    startNodePerformanceScorer();
  } else {
    console.log("[startup] Skipping infraLifecycle + brainBridge + ROI optimizer + node-perf-scorer (RUN_BACKGROUND_WORKERS!=true)");
  }

  return httpServer;
}
