import type { Express, Request, Response, NextFunction } from "express";
import type { Pool } from "pg";
import { storage } from "../../storage";
import {
  createWebhookHelpers,
  type WebhookContext,
  type WebhookHelpers,
  type StorageType,
} from "./shared";
import { mountSesWebhook } from "./ses";
import { mountMailgunWebhook } from "./mailgun";
import { mountSendGridWebhook } from "./sendgrid";
import { recordWebhookOutcome, providerFromPath } from "../../utils/webhook-stats";

export { createWebhookHelpers } from "./shared";
export type { WebhookContext, WebhookHelpers } from "./shared";

/**
 * Mounts all provider webhook endpoints (currently SES + Mailgun).
 * Returns the helpers object so the rest of routes.ts can reuse the
 * same validateWebhookToken / safeAddSuppression closures.
 */
export function mountProviderWebhooks(
  app: Express,
  deps: { pool: Pool; storage?: StorageType }
): WebhookHelpers {
  const storageImpl = (deps.storage ?? storage) as unknown as StorageType;
  const helpers = createWebhookHelpers(storageImpl);
  const ctx: WebhookContext = { storage: storageImpl, pool: deps.pool, helpers };

  // Task #14: instrument inbound webhook outcomes per-provider so a silent
  // signature/auth storm (the May-2026 Mailgun phantom-403 class) trips
  // `webhookHealth.degraded:true` within minutes instead of days. This MUST
  // be installed before the route handlers so res.on('finish') fires after
  // the handler resolves the response. The categorizer ignores 1xx/3xx and
  // any path that isn't /api/webhooks/{mailgun,sendgrid,ses}.
  app.use("/api/webhooks", (req: Request, res: Response, next: NextFunction) => {
    // Use originalUrl (always the full path including the mount prefix) so
    // we don't trip over Express's req.path being mount-relative inside an
    // app.use(prefix, fn). Strip query string before matching. providerFromPath
    // also accepts the mounted-relative form as a defense-in-depth.
    const fullPath = (req.originalUrl || req.url || "").split("?")[0];
    const provider = providerFromPath(fullPath);
    if (provider === "unknown") return next();
    res.on("finish", () => {
      try {
        recordWebhookOutcome(provider, res.statusCode);
      } catch {
        // Stats are best-effort; never let observability break ingestion.
      }
    });
    next();
  });

  mountSesWebhook(app, ctx);
  mountMailgunWebhook(app, ctx);
  mountSendGridWebhook(app, ctx);

  return helpers;
}
