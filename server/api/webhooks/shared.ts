import type { Request, Express } from "express";
import crypto from "crypto";
import type { Pool } from "pg";

// Storage is duck-typed here (we only need three methods) to avoid pulling
// the full IStorage class type into this module — keeps webhook files free
// of cycles with server/storage.ts.
export type StorageType = {
  getSuppression: (email: string) => Promise<any>;
  createSuppression: (input: any) => Promise<any>;
  incrementSoftBounce: (email: string, reason: string) => Promise<any>;
  escalateBounceToGsl: (email: string) => Promise<any>;
  getQueueItemByProviderMessageId: (id: string) => Promise<any>;
};

export interface WebhookContext {
  storage: StorageType;
  pool: Pool;
  helpers: WebhookHelpers;
}

export interface WebhookHelpers {
  validateWebhookToken: (req: Request, provider?: "ses" | "mailgun" | "generic") => boolean;
  safeAddSuppression: (
    email: string,
    reason: string,
    source: string,
    brandId?: number | null
  ) => Promise<boolean>;
}

export function createWebhookHelpers(storage: StorageType): WebhookHelpers {
  const validateWebhookToken = (
    req: Request,
    provider?: "ses" | "mailgun" | "generic"
  ): boolean => {
    const token =
      (req.headers["x-webhook-token"] as string) || (req.query?.token as string);
    let expectedToken: string | undefined;
    if (provider === "ses") {
      expectedToken = process.env.WEBHOOK_SECRET_SES || process.env.WEBHOOK_SECRET;
    } else if (provider === "mailgun") {
      expectedToken = process.env.WEBHOOK_SECRET_MAILGUN || process.env.WEBHOOK_SECRET;
    } else {
      expectedToken = process.env.WEBHOOK_SECRET_GENERIC || process.env.WEBHOOK_SECRET;
    }

    if (!expectedToken) {
      console.error("WEBHOOK_SECRET not configured - webhooks disabled for security");
      return false;
    }

    if (!token) return false;
    try {
      const tokenBuf = Buffer.from(token);
      const expectedBuf = Buffer.from(expectedToken);
      if (tokenBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(tokenBuf, expectedBuf);
    } catch {
      return false;
    }
  };

  const safeAddSuppression = async (
    email: string,
    reason: string,
    source: string,
    brandId?: number | null
  ): Promise<boolean> => {
    try {
      const isBounceOrComplaint = ["bounce", "complaint"].includes(reason);
      const existing = await storage.getSuppression(email);

      if (existing) {
        // Audit Wave-7 F2 (2026-05-05): the suppression PK is `email`, so
        // only ONE row can exist per address. If a brand-scoped unsubscribe
        // (isGlobal=false) is already present, a later bounce/complaint must
        // UPGRADE the row to global — otherwise the address keeps receiving
        // mail from OTHER brands despite a confirmed bounce/spam complaint.
        if (isBounceOrComplaint && existing.isGlobal === false) {
          const { db } = await import("../../db");
          const { suppression } = await import("@shared/schema");
          const { eq } = await import("drizzle-orm");
          await db.update(suppression).set({
            reason,
            source: `${source} (upgraded from brand:${existing.brandId ?? '?'})`,
            brandId: null,
            isGlobal: true,
          }).where(eq(suppression.email, email));
          return true;
        }
        return false;
      }

      await storage.createSuppression({
        email,
        reason,
        source,
        brandId: isBounceOrComplaint ? null : brandId || null,
        isGlobal: isBounceOrComplaint ? true : !brandId,
      });
      return true;
    } catch (error: any) {
      if (error?.code === "23505") return false;
      throw error;
    }
  };

  return { validateWebhookToken, safeAddSuppression };
}

export type MountFn = (app: Express, ctx: WebhookContext) => void;
