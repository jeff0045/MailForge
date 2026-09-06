/**
 * B-PROMO 2026-05-22: fire-and-forget recorder for the Promotions Feed.
 *
 * Called from BOTH dispatch paths (email-sender.ts auto-sender, and
 * multi-node-processor.ts brain-push) immediately after a successful
 * provider.send. Wrapped so a write failure NEVER blocks or fails the
 * actual email — the send already left our infrastructure; losing a
 * feed row is purely a UX miss, not a correctness issue.
 *
 * Body truncation guard: hard cap at 1 MiB per row to protect against
 * pathological templates. At 25 KB average that's a 40× headroom.
 */
import { storage } from "../storage";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB safety cap

function truncate(s: string | null | undefined): string | null {
  if (!s) return null;
  if (Buffer.byteLength(s, "utf8") <= MAX_BODY_BYTES) return s;
  // Hard byte-bounded slice. Round down to a safe char boundary.
  return Buffer.from(s, "utf8").slice(0, MAX_BODY_BYTES).toString("utf8") + "\n…[truncated]";
}

export interface PromotionRecordInput {
  sendQueueId?: number | null;
  campaignId?: number | null;
  templateId?: number | null;
  brandId?: number | null;
  nodeId?: number | null;
  contactId?: number | null;
  recipientEmail: string;
  fromEmail?: string | null;
  subject?: string | null;
  htmlBody?: string | null;
  textBody?: string | null;
  provider?: string | null;
  providerMessageId?: string | null;
}

export function recordPromotionSendAsync(input: PromotionRecordInput): void {
  // Fire-and-forget. We do NOT await — by design. The dispatch hot path
  // already returned `success` to the caller; this row is for the UI.
  void (async () => {
    try {
      await storage.recordPromotionSend({
        sendQueueId: input.sendQueueId ?? null,
        campaignId: input.campaignId ?? null,
        templateId: input.templateId ?? null,
        brandId: input.brandId ?? null,
        nodeId: input.nodeId ?? null,
        contactId: input.contactId ?? null,
        recipientEmail: input.recipientEmail,
        fromEmail: input.fromEmail ?? null,
        subject: input.subject ?? null,
        htmlBody: truncate(input.htmlBody),
        textBody: truncate(input.textBody),
        provider: input.provider ?? null,
        providerMessageId: input.providerMessageId ?? null,
      });
    } catch (err) {
      // Swallow — never let feed-recording back-pressure the dispatcher.
      // Logged at warn level so a sustained outage shows up in pm2 logs.
      // (No structured logger here to avoid the import cycle with storage.)
      console.warn("[promotion-recorder] record failed:", err instanceof Error ? err.message : String(err));
    }
  })();
}
