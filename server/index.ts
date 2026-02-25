import express, { type Request, Response, NextFunction } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { startCampaignScheduler } from "./services/campaign-scheduler";
import { startWeeklyCrons } from "./services/weekly-cron";
import { startAutoSender } from "./services/auto-sender";
import { startBrainQueueWorker } from "./services/brain-queue-worker";
import { warmupScheduler } from "./services/warmup-scheduler";
import { storage } from "./storage";

declare module "express-session" {
  interface SessionData {
    isAuthenticated: boolean;
    loginTime: number;
  }
}

const app = express();
const httpServer = createServer(app);

app.set("trust proxy", 1);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    limit: '50mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

const PgStore = connectPgSimple(session);

app.use(
  session({
    store: new PgStore({
      conString: process.env.DATABASE_URL,
      tableName: "session",
      pruneSessionInterval: 60 * 15,
      createTableIfMissing: true,
    }),
    secret: process.env.SESSION_SECRET || "mailforge-dev-secret-change-me",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: "lax",
    },
  })
);

const PUBLIC_PATHS = [
  "/api/auth/login",
  "/api/auth/status",
  "/api/auth/logout",
  "/api/unsubscribe",
  "/api/contacts/set-language",
  "/api/webhooks",
  "/api/track",
  "/api/pixel.gif",
  "/api/click",
  "/unsubscribe",
  "/api/v1/deliver",
  "/api/v1/test",
  "/api/v1/deliverability",
  "/api/v1/capacity",
  "/api/v1/baseline",
  "/api/v1/email/send",
  "/api/v1/email/status",
  "/api/v1/connection-pool",
  "/api/v1/health",
  "/api/v1/telemetry",
  "/api/v1/ready",
  "/api/v1/trace",
  "/api/v1/traces",
];

app.use(async (req: Request, res: Response, next: NextFunction) => {
  if (!req.path.startsWith("/api/")) {
    return next();
  }

  if (PUBLIC_PATHS.some(p => req.path.startsWith(p))) {
    return next();
  }

  if (!process.env.ADMIN_PASSWORD) {
    return next();
  }

  if (req.session?.isAuthenticated) {
    return next();
  }

  const apiKeyHeader = req.headers["x-api-key"] as string | undefined;
  if (apiKeyHeader) {
    try {
      const apiKey = await storage.getApiKeyByKey(apiKeyHeader);
      if (apiKey) {
        storage.updateApiKeyLastUsed(apiKey.id).catch(() => {});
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
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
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

    res.status(status).json({ message });
    throw err;
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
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
      startCampaignScheduler();
      startWeeklyCrons();
      startAutoSender();
      startBrainQueueWorker();
      warmupScheduler.start();
      log("WarmupScheduler started - daily counters reset at midnight, warmup days advance automatically", "warmup");
    },
  );
})();
