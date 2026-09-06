/**
 * Shared per-item pipeline for the Brain → MailForge delivery intake:
 *   POST /api/v1/deliver         (single item)
 *   POST /api/v1/deliver/batch   (up to 1000 items)
 *
 * Refactor #1 of the 2026-07-01 architecture review. Before this module,
 * the two endpoints in server/routes.ts carried near-identical ~300-line
 * copies of the same pipeline (validation → content gate → payload
 * consistency → campaign gates → escalation promotion → contact
 * resolution → dedupe → enqueue). Every fix had to be applied twice —
 * the Bug 1 contact-resolution fix (2026-07-01) needed careful dual
 * wiring for exactly that reason. This module is now the ONLY
 * implementation; both routes call processDeliverItem() and map the
 * returned outcome to their respective HTTP contracts.
 *
 * Contract-preservation rules (Brain compatibility — do NOT change
 * lightly):
 *   - The outcome union carries every field the routes need to produce
 *     byte-identical response shapes to the pre-refactor handlers.
 *   - Check ordering is canonicalized to the single-endpoint order:
 *     content gate → payload consistency → campaignId range → campaign
 *     lookup → sendable gate → escalation promotion → scheduledAt parse
 *     → contact resolution → dedupe → enqueue. (The batch endpoint
 *     previously ran the campaignId-range check first; for the
 *     pathological both-invalid case an item now reports the content
 *     filter instead of the range error — strictly more useful to Brain.)
 *   - CampaignNotSendableError and the storage orphan-row guard are
 *     caught HERE (around createQueueItem) and surfaced as outcomes, so
 *     neither can escape as a 5xx. The routes keep their own
 *     isOrphanContactQueueError backstop in the outer catch as defence
 *     in depth.
 */
import { z } from "zod";
import { storage } from "../storage";
import { db } from "../db";
import { auditLog } from "@shared/schema";
import { resolveDeliverContact, isOrphanContactQueueError } from "../utils/deliver-contact-resolution";
import { checkBrainPayloadConsistency, getConsistencyMode } from "../utils/brain-payload-consistency";
import { NON_SENDABLE_CAMPAIGN_STATES, CampaignNotSendableError } from "../utils/campaign-status";
import { traceCorridor } from "../services/trace-corridor";
import { createLogger } from "../utils/structured-logger";
import { getPredictiveScheduleForContact } from "../utils/predictive-send-time";
import type { Campaign } from "@shared/schema";

const plog = createLogger("brain-api");

// ─────────────────────────────────────────────────────────────────────────
// Audit trail for Brain /deliver rejections (2026-07-05).
// content_filtered + consistency_rejected previously left only a pm2 log
// line, so operators could not answer "why did this Brain email never send"
// from the DB. We now persist a MASKED audit row. The write is best-effort:
// an audit failure must NEVER turn a clean reject into a 5xx to Brain.
// ─────────────────────────────────────────────────────────────────────────
const INT4_MAX = 2147483647;
// The rejection audit write must NEVER delay the reject response. It is invoked
// fire-and-forget by callers (void), and internally bounded by this timeout so a
// stalled DB connection can't pin the write indefinitely.
const AUDIT_WRITE_TIMEOUT_MS = 2000;
function maskAuditEmail(email: string): string {
  const raw = String(email || "");
  const at = raw.indexOf("@");
  if (at <= 0) return "***";
  return `${raw.slice(0, 1)}***${raw.slice(at)}`;
}
async function auditDeliverRejection(
  kind: "content_filtered" | "consistency_rejected",
  campaignId: number,
  recipientEmail: string,
  detail: Record<string, unknown>,
): Promise<void> {
  try {
    // campaignId can be out of int4 range here (content gate runs BEFORE the
    // campaignId sanity check), so only use it as objectId when it is safe;
    // the raw value is always preserved in afterState.
    const objectId =
      Number.isInteger(campaignId) && campaignId >= 0 && campaignId <= INT4_MAX
        ? campaignId
        : null;
    const writePromise = db.insert(auditLog).values({
      action: `brain_deliver_${kind}`,
      objectType: "campaign",
      objectId,
      afterState: { kind, campaignId, recipient: maskAuditEmail(recipientEmail), ...detail },
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("audit_write_timeout")), AUDIT_WRITE_TIMEOUT_MS);
      timer.unref();
    });
    try {
      await Promise.race([writePromise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    plog.warn("deliver_rejection_audit_failed", {
      kind,
      campaignId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Schemas (shared by both endpoints; the batch schema wraps the item schema)
// ─────────────────────────────────────────────────────────────────────────

export const brainDeliverySchema = z.object({
  recipientEmail: z.string().transform(s => s.trim()).pipe(z.string().email()),
  contactId: z.coerce.number().int().nonnegative(),
  renderedSubject: z.string().min(1),
  renderedHtml: z.string().min(1),
  renderedText: z.string().optional(),
  fromEmail: z.string().transform(s => s.trim()).pipe(z.string().email()),
  fromName: z.string().optional(),
  replyTo: z.string().transform(s => s.trim()).pipe(z.string().email()).optional(),
  unsubscribeUrl: z.string().url().refine(
    (u) => /^https?:\/\//i.test(u),
    { message: "unsubscribeUrl must use an http(s) scheme" },
  ),
  unsubscribeMailto: z.string().optional(),
  campaignId: z.coerce.number().int().positive(),
  brandId: z.coerce.number().int().nonnegative().optional(),
  engagementScore: z.number().min(0).max(100).optional(),
  priority: z.enum(["immediate", "high", "normal", "low"]).optional(),
  preferredNodeType: z.enum(["smtp", "ses", "mailgun", "sendgrid"]).optional(),
  metadata: z.record(z.string()).optional(),
  callbackUrl: z.string().url().optional(),
  scheduledAt: z.string().datetime().optional(),
});

export type BrainDeliveryPayload = z.infer<typeof brainDeliverySchema>;

export const brainBatchSchema = z.object({
  items: z.array(brainDeliverySchema).min(1).max(1000),
});

// ─────────────────────────────────────────────────────────────────────────
// Content day-mismatch filter + per-recipient rejection tracking
// ─────────────────────────────────────────────────────────────────────────

export function detectDayMismatchContent(subject: string, html?: string): { rejected: boolean; reason?: string } {
  const subjectLower = (subject || "").toLowerCase();
  const htmlLower = (html || "").toLowerCase();

  const dailyPatterns = [
    /\bdaily\b/, /\btäglich\b/, /\bquotidien(ne)?\b/, /\bdiaria?\b/, /\bdzienn[aey]\b/,
    /\bpäivittäi/,
  ];
  const fridayPatterns = [
    /\bfriday\b/, /\bfreitag\b/, /\bvendredi\b/, /\bviernes\b/, /\bfredag\b/, /\bpiątek\b/,
  ];
  const saturdayPatterns = [
    /\bsaturday\b/, /\bsamstag\b/, /\bsamedi\b/, /\bsábado\b/, /\blördag\b/, /\bsobota\b/,
  ];
  const sundayPatterns = [
    /\bsunday\b/, /\bsonntag\b/, /\bdimanche\b/, /\bdomingo\b/, /\bsöndag\b/, /\bniedziela\b/,
  ];

  const now = new Date();
  const utcDay = now.getUTCDay();

  const isDailyContent = dailyPatterns.some(p => p.test(subjectLower));
  const isFridayContent = fridayPatterns.some(p => p.test(subjectLower) || p.test(htmlLower));
  const isSaturdayContent = saturdayPatterns.some(p => p.test(subjectLower));
  const isSundayContent = sundayPatterns.some(p => p.test(subjectLower));

  if (isDailyContent && (utcDay === 5 || utcDay === 6)) {
    return { rejected: true, reason: "Daily-themed content rejected on Friday/Saturday — not appropriate for weekend batch" };
  }

  if (isFridayContent && utcDay !== 5 && utcDay !== 4) {
    return { rejected: true, reason: `Friday-themed content rejected on day ${utcDay} (0=Sun..6=Sat)` };
  }

  if (isSaturdayContent && utcDay !== 6 && utcDay !== 5) {
    return { rejected: true, reason: `Saturday-themed content rejected on day ${utcDay}` };
  }

  if (isSundayContent && utcDay !== 0 && utcDay !== 6) {
    return { rejected: true, reason: `Sunday-themed content rejected on day ${utcDay}` };
  }

  return { rejected: false };
}

const contentFilterRejections = new Map<string, { count: number; lastSeen: number }>();
export const REJECTION_THRESHOLD = 3;
const REJECTION_WINDOW_MS = 3600_000;

setInterval(() => {
  const cutoff = Date.now() - REJECTION_WINDOW_MS;
  for (const [key, entry] of contentFilterRejections) {
    if (entry.lastSeen < cutoff) contentFilterRejections.delete(key);
  }
}, 300_000).unref();

function trackContentRejection(recipientEmail: string, campaignId: number): { blocked: boolean; rejectionCount: number } {
  const key = `${recipientEmail}:${campaignId}`;
  const entry = contentFilterRejections.get(key);
  const now = Date.now();

  if (!entry || entry.lastSeen < now - REJECTION_WINDOW_MS) {
    contentFilterRejections.set(key, { count: 1, lastSeen: now });
    return { blocked: false, rejectionCount: 1 };
  }

  entry.count++;
  entry.lastSeen = now;
  return { blocked: entry.count > REJECTION_THRESHOLD, rejectionCount: entry.count };
}

// ─────────────────────────────────────────────────────────────────────────
// ISP extraction + interleaving (batch endpoint scheduling helpers)
// ─────────────────────────────────────────────────────────────────────────

export function extractIspFromEmail(email: string): string {
  const domain = email.split("@")[1]?.toLowerCase() || "unknown";
  if (domain.includes("gmail") || domain.includes("googlemail")) return "gmail";
  if (domain.includes("yahoo") || domain.includes("ymail") || domain.includes("rocketmail")) return "yahoo";
  if (domain.includes("outlook") || domain.includes("hotmail") || domain.includes("live.com") || domain.includes("msn.com")) return "microsoft";
  if (domain.includes("aol")) return "aol";
  if (domain.includes("icloud") || domain.includes("me.com") || domain.includes("mac.com")) return "apple";
  if (domain.includes("mail.ru") || domain.includes("inbox.ru") || domain.includes("list.ru") || domain.includes("bk.ru")) return "mailru";
  if (domain.includes("yandex") || domain.includes("ya.ru")) return "yandex";
  if (domain.includes("proton") || domain.includes("protonmail")) return "proton";
  if (domain.includes("zoho")) return "zoho";
  return domain;
}

export function interleaveByIsp<T extends { isp: string }>(items: T[]): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const bucket = buckets.get(item.isp) || [];
    bucket.push(item);
    buckets.set(item.isp, bucket);
  }

  const sortedKeys = [...buckets.keys()].sort((a, b) => (buckets.get(b)?.length || 0) - (buckets.get(a)?.length || 0));
  const result: T[] = [];
  let remaining = items.length;

  while (remaining > 0) {
    for (const key of sortedKeys) {
      const bucket = buckets.get(key);
      if (bucket && bucket.length > 0) {
        result.push(bucket.shift()!);
        remaining--;
      }
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────
// Outcome union — carries everything either route needs to reproduce its
// pre-refactor response shapes exactly.
// ─────────────────────────────────────────────────────────────────────────

export type DeliverOutcome =
  | {
      kind: "content_filtered";
      reason: string;
      rejectionCount: number;
      resubmissionBlocked: boolean;
    }
  | {
      kind: "consistency_rejected";
      rule: string;
      reason: string;
      rejectionCount: number;
      resubmissionBlocked: boolean;
    }
  | { kind: "invalid_campaign_id" }
  | { kind: "campaign_not_found" }
  | { kind: "campaign_not_sendable"; campaignId: number | null; campaignStatus: string }
  | { kind: "invalid_scheduled_at" }
  | {
      kind: "resolution_rejected";
      httpStatus: number;
      errorCode: string;
      permanent: boolean;
      retryable: boolean;
      detail: string;
    }
  | {
      kind: "deduplicated";
      queueItemId: number;
      status: string;
      priority: string | null;
    }
  | { kind: "orphan_race" }
  | {
      kind: "queued";
      queueItemId: number;
      priority: string;
      scheduledSendTime: Date | null;
      contactId: number;
      contactAutoCreated: boolean;
      contactRemapped: boolean;
    };

export interface ProcessDeliverInput {
  payload: BrainDeliveryPayload;
  /** Full correlation id for this item (batch routes pass `${batchId}-${index}`). */
  correlationId: string | null;
  /** Batch endpoint passes a shared per-request cache to avoid N campaign lookups. */
  campaignCache?: Map<number, Campaign>;
}

// ─────────────────────────────────────────────────────────────────────────
// The pipeline
// ─────────────────────────────────────────────────────────────────────────

export async function processDeliverItem(input: ProcessDeliverInput): Promise<DeliverOutcome> {
  const { payload, correlationId, campaignCache } = input;

  // 1. Content day-mismatch gate.
  const contentCheck = detectDayMismatchContent(payload.renderedSubject, payload.renderedHtml);
  if (contentCheck.rejected) {
    const rejection = trackContentRejection(payload.recipientEmail, payload.campaignId);
    plog.warn("content_filtered", {
      recipientEmail: payload.recipientEmail,
      campaignId: payload.campaignId,
      reason: contentCheck.reason,
      rejectionCount: rejection.rejectionCount,
      resubmissionBlocked: rejection.blocked,
    });
    void auditDeliverRejection("content_filtered", payload.campaignId, payload.recipientEmail, {
      reason: contentCheck.reason,
      rejectionCount: rejection.rejectionCount,
      resubmissionBlocked: rejection.blocked,
    });
    return {
      kind: "content_filtered",
      reason: contentCheck.reason!,
      rejectionCount: rejection.rejectionCount,
      resubmissionBlocked: rejection.blocked,
    };
  }

  // 2. Brain payload internal-consistency validator (2026-05-06). Catches
  // Brain-renderer bugs like #2644825 (metadata + subject promise "100 Free
  // Spins" but body never mentions them). Gated by env
  // BRAIN_PAYLOAD_CONSISTENCY_MODE: off | log (default) | enforce.
  const consistencyMode = getConsistencyMode();
  if (consistencyMode !== "off") {
    const cc = checkBrainPayloadConsistency({
      renderedSubject: payload.renderedSubject,
      renderedHtml: payload.renderedHtml,
      metadata: payload.metadata,
    });
    if (!cc.ok) {
      plog.warn("payload_consistency", {
        mode: consistencyMode,
        recipientEmail: payload.recipientEmail,
        campaignId: payload.campaignId,
        rule: cc.rule,
        reason: cc.reason,
        promoCode: payload.metadata?.promoCode,
      });
      if (consistencyMode === "enforce") {
        const rejection = trackContentRejection(payload.recipientEmail, payload.campaignId);
        void auditDeliverRejection("consistency_rejected", payload.campaignId, payload.recipientEmail, {
          rule: cc.rule ?? "unknown",
          reason: cc.reason ?? "payload consistency check failed",
          rejectionCount: rejection.rejectionCount,
          resubmissionBlocked: rejection.blocked,
        });
        return {
          kind: "consistency_rejected",
          rule: cc.rule ?? "unknown",
          reason: cc.reason ?? "payload consistency check failed",
          rejectionCount: rejection.rejectionCount,
          resubmissionBlocked: rejection.blocked,
        };
      }
    }
  }

  // 3. campaignId sanity (Brain once shipped a timestamp instead of an id).
  if (payload.campaignId > 2147483647) {
    return { kind: "invalid_campaign_id" };
  }

  // 4. Campaign lookup (batch shares a per-request cache).
  let campaign = campaignCache?.get(payload.campaignId);
  if (!campaign) {
    campaign = await storage.getCampaign(payload.campaignId);
    if (campaign && campaignCache) campaignCache.set(payload.campaignId, campaign);
  }
  if (!campaign) {
    return { kind: "campaign_not_found" };
  }

  // 5. Wave D — campaign-status gate. Without this, the intake silently
  // accumulates 'queued' rows for paused campaigns (the storage-level claim
  // gate keeps them from sending, but the table bloats and the 202 response
  // misleads Brain into thinking the row was accepted for delivery).
  if (NON_SENDABLE_CAMPAIGN_STATES.has(campaign.status as string)) {
    return {
      kind: "campaign_not_sendable",
      campaignId: campaign.id,
      campaignStatus: campaign.status as string,
    };
  }

  // 6. P1-8: Escalation auto-promotion. Brain mis-classifies 96% of
  // escalation rows as priority="normal" — they sit behind bulk Daily Matrix
  // sends and miss their window. If the campaign name contains "escalation"
  // OR the payload metadata has escalationStepIndex >= 1, force
  // priority="high" regardless of what Brain shipped.
  const isEscalationCampaign = (campaign.name || "").toLowerCase().includes("escalation");
  const meta: any = (payload as any).metadata || {};
  const hasEscalationStep = typeof meta.escalationStepIndex === "number" && meta.escalationStepIndex >= 1;
  const isEscalation = isEscalationCampaign || hasEscalationStep;
  const priority = isEscalation ? "high" : (payload.priority || (
    payload.engagementScore && payload.engagementScore >= 80 ? "high" :
    payload.engagementScore && payload.engagementScore <= 20 ? "low" : "normal"
  ));

  // 7. scheduledAt parse.
  let scheduledSendTime: Date | null = null;
  if (payload.scheduledAt) {
    scheduledSendTime = new Date(payload.scheduledAt);
    if (isNaN(scheduledSendTime.getTime())) {
      return { kind: "invalid_scheduled_at" };
    }
  }

  // 8. Bug 1 fix (Brain fix request 2026-07-01): resolve the contact BEFORE
  // enqueueing. Unknown contactId used to fall through to createQueueItem's
  // orphan-row guard → generic 500 → Brain circuit-breaker trips. Now:
  // suppression-guarded auto-upsert (see utils/deliver-contact-resolution.ts).
  const resolution = await resolveDeliverContact(storage, {
    contactId: payload.contactId,
    recipientEmail: payload.recipientEmail,
    brandId: payload.brandId ?? (campaign.brandId ?? null),
  });
  if (!resolution.ok) {
    plog.warn("contact_resolution_reject", {
      recipientEmail: payload.recipientEmail,
      contactId: payload.contactId,
      campaignId: payload.campaignId,
      resolutionReject: resolution.errorCode,
      detail: resolution.detail,
    });
    return {
      kind: "resolution_rejected",
      httpStatus: resolution.httpStatus,
      errorCode: resolution.errorCode,
      permanent: resolution.permanent,
      retryable: resolution.retryable,
      detail: resolution.detail,
    };
  }
  const resolvedContactId = resolution.contactId;
  if (resolution.created || resolution.remapped) {
    plog.info("contact_resolution", {
      recipientEmail: payload.recipientEmail,
      requestedContactId: payload.contactId,
      resolvedContactId,
      created: resolution.created || undefined,
      remapped: resolution.remapped || undefined,
    });
  }

  // 9. Dedupe: an existing pending row for (contact, campaign) short-circuits.
  const existingItem = await storage.getPendingBrainQueueItem(resolvedContactId, payload.campaignId);
  if (existingItem) {
    return {
      kind: "deduplicated",
      queueItemId: existingItem.id,
      status: existingItem.status,
      priority: existingItem.priority ?? null,
    };
  }

  // 9b. Predictive send-time (audit 2026-08-08, reworked after architect
  // review). When Brain didn't pin a scheduledAt, and PREDICTIVE_SEND_TIME=true,
  // stamp the contact's learned genuine-engagement hour into
  // scheduled_send_time (the worker already respects it).
  // Hot-path budget: placed AFTER dedupe (deduplicated rows pay nothing) and
  // uses the timezone the resolver already had in hand — NO extra getContact.
  // Cold-cache cost is one indexed per-contact events aggregate, cached 6h.
  // Deliberately EXCLUDED: `immediate` priority, and escalation step-0 welcome
  // sends (registration-triggered — must fire instantly). Escalation
  // follow-ups (stepIndex >= 1) and normal promo sends are eligible.
  // Never blocks intake: any failure or missing data → send now, as before.
  // Guard: script/test-brain-predictive-schedule.ts
  if (
    !scheduledSendTime &&
    payload.priority !== "immediate" &&
    (hasEscalationStep || !isEscalation)
  ) {
    const predicted = await getPredictiveScheduleForContact(
      resolvedContactId,
      resolution.contactTimezone,
    );
    if (predicted) {
      scheduledSendTime = predicted;
      plog.info("predictive_schedule", {
        contactId: resolvedContactId,
        campaignId: payload.campaignId,
        scheduledSendTime: predicted.toISOString(),
      });
    }
  }

  // 10. Enqueue. CampaignNotSendableError (operator-pause-mid-flight tight
  // race — the storage-boundary gate is authoritative) and the orphan-row
  // guard (contact vanished between resolution and enqueue, e.g. concurrent
  // GDPR purge) are caught HERE so neither can ever surface as a 5xx.
  // T1 (2026-07-05): resolve brandId from the campaign when Brain omits it.
  // Brain never sends brandId, so promotion_sends.brand_id was NULL for 100%
  // of brain-push rows and the Feedback-ID header fell back to 'default'. The
  // campaign is already loaded here, so this adds NO DB call to the hot
  // dispatch path — the brain-push dispatcher reads brandId straight off the
  // persisted brainPayload.
  const resolvedBrandId = payload.brandId ?? (campaign.brandId ?? null);
  let queueItem;
  try {
    queueItem = await storage.createQueueItem({
      campaignId: payload.campaignId,
      contactId: resolvedContactId,
      status: "queued",
      priority,
      source: "brain_api",
      correlationId,
      // Stamp the RESOLVED contact id into the persisted payload so every
      // downstream consumer (worker compliance gates, callbacks, admin UI)
      // sees the id the row was actually enqueued for — never Brain's
      // original id when resolution remapped or auto-created the contact.
      // Also stamp the resolved brandId (T1) so the brain-push dispatcher's
      // promotion-send recorder + Feedback-ID header get real attribution.
      brainPayload: { ...payload, contactId: resolvedContactId, brandId: resolvedBrandId ?? undefined } as unknown as Record<string, unknown>,
      scheduledSendTime,
    });
  } catch (err) {
    if (err instanceof CampaignNotSendableError) {
      return {
        kind: "campaign_not_sendable",
        campaignId: err.campaignId,
        campaignStatus: err.campaignStatus,
      };
    }
    if (isOrphanContactQueueError(err)) {
      return { kind: "orphan_race" };
    }
    throw err;
  }

  // 11. Trace + structured log.
  if (correlationId) {
    traceCorridor.recordTransition(correlationId, "queued", {
      queueItemId: queueItem.id,
      campaignId: payload.campaignId,
      callbackUrl: payload.callbackUrl,
    });
  }
  plog.info("queued", {
    correlationId: correlationId || undefined,
    queueItemId: queueItem.id,
    recipient: payload.recipientEmail,
    campaignId: payload.campaignId,
  });

  return {
    kind: "queued",
    queueItemId: queueItem.id,
    priority,
    scheduledSendTime,
    contactId: resolvedContactId,
    contactAutoCreated: resolution.created === true,
    contactRemapped: resolution.remapped === true,
  };
}
