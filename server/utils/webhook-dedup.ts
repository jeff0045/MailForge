import { db } from "../db";
import { webhookEvents } from "@shared/schema";
import { eq, and } from "drizzle-orm";

// Audit fix #8 (Qwen3-Max 2026-05-13): when the dedup INSERT fails on a DB
// error we still fail-OPEN (process the event) because losing real events is
// strictly worse than the rare double-process. But the previous code only
// emitted a single console.error per occurrence, which was invisible to ops.
// We now bump a counter exposed via getWebhookDedupStats() so /api/health and
// the webhook-stats degraded check can surface a sustained DB-error storm.
const dedupStats = {
  totalCalls: 0,
  newEvents: 0,
  duplicates: 0,
  missingEventId: 0,
  dbErrors: 0,
  lastDbError: null as string | null,
  lastDbErrorAt: 0,
};

export function getWebhookDedupStats() {
  return { ...dedupStats };
}

/**
 * Records an inbound webhook event with provider-level idempotency.
 * Returns `true` if the event is NEW and should be processed.
 * Returns `false` if it's a duplicate (already seen) — caller should skip processing.
 *
 * If providerEventId is missing or empty, this returns true (cannot dedup) and logs a warning.
 */
export async function recordWebhookEventOnce(args: {
  provider: string;
  providerEventId: string | null | undefined;
  eventType: string;
  rawPayload: Record<string, unknown>;
}): Promise<{ isNew: boolean; reason?: string }> {
  const { provider, providerEventId, eventType, rawPayload } = args;
  dedupStats.totalCalls++;

  if (!providerEventId || String(providerEventId).trim() === "") {
    dedupStats.missingEventId++;
    console.warn(`[webhook-dedup] missing_provider_event_id provider=${provider} type=${eventType} — cannot dedup`);
    return { isNew: true, reason: "missing_provider_event_id" };
  }

  try {
    const result = await db.insert(webhookEvents).values({
      provider,
      providerEventId: String(providerEventId).slice(0, 255),
      eventType,
      rawPayload,
    }).onConflictDoNothing({ target: [webhookEvents.provider, webhookEvents.providerEventId] }).returning({ id: webhookEvents.id });

    if (result.length === 0) {
      dedupStats.duplicates++;
      return { isNew: false, reason: "duplicate" };
    }
    dedupStats.newEvents++;
    return { isNew: true };
  } catch (err) {
    // On DB error, fail OPEN (process the event) to avoid losing real events.
    // BUT bump observability counters so a sustained dedup-DB outage surfaces
    // in /api/v1/webhooks/health (we'd otherwise silently double-process).
    const msg = err instanceof Error ? err.message : String(err);
    dedupStats.dbErrors++;
    dedupStats.lastDbError = msg;
    dedupStats.lastDbErrorAt = Date.now();
    console.error(`[webhook-dedup] insert_failed — failing open`, {
      provider, providerEventId, eventType, error: msg,
    });
    return { isNew: true, reason: "db_error" };
  }
}
