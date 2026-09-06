import type { Express } from "express";
import crypto from "crypto";
import { recordWebhookEventOnce } from "../../utils/webhook-dedup";
import { writeEvent } from "../../utils/event-writer";
import type { WebhookContext, MountFn } from "./shared";
import { SOFT_BOUNCE_ESCALATION_THRESHOLD } from "../../utils/bounce-thresholds";
import { mirrorBounceOrComplaint } from "../../utils/event-mirror";

/**
 * SendGrid Webhook Handler (T-H5)
 *
 * SendGrid posts an array of events to a single endpoint. Auth model:
 *   1) ECDSA signature over the raw body using SENDGRID_WEBHOOK_PUBLIC_KEY
 *      (the modern "Signed Event Webhook" feature). Required when set.
 *   2) Shared-token fallback (X-Webhook-Token) using WEBHOOK_SECRET_SENDGRID
 *      or WEBHOOK_SECRET — only allowed when SENDGRID_ALLOW_TOKEN_FALLBACK=true
 *      OR no public key is configured.
 *
 * Handles: delivered, open, click, bounce, dropped, spamreport, unsubscribe,
 * group_unsubscribe, deferred (logged only).
 *
 * Updates send_queue.delivered_at / status='delivered' for matching message
 * IDs and emits one row in `events` per accepted webhook event. All events
 * are dedup'd by sg_event_id via recordWebhookEventOnce.
 */
export const mountSendGridWebhook: MountFn = (app: Express, ctx: WebhookContext) => {
  const { storage, pool, helpers } = ctx;
  const { validateWebhookToken, safeAddSuppression } = helpers;

  // Audit fix C9 (2026-05-21, corrected per architect review): the real
  // "reject everything" condition is `!pubKey && !WEBHOOK_SECRET_GENERIC &&
  // !WEBHOOK_SECRET`. Line ~104 of this file shows that when pubKey is unset,
  // the handler falls through to `validateWebhookToken(req, "generic")` which
  // reads `WEBHOOK_SECRET_GENERIC || WEBHOOK_SECRET` directly — the
  // SENDGRID_ALLOW_TOKEN_FALLBACK gate only applies when pubKey IS set.
  // Loud WARN at mount time matches the Mailgun signing-key pattern.
  // Regression: script/test-batch1-security-hardening.ts [SENDGRID-BOOT-WARN].
  const pubKey = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
  const tokenSecret = process.env.WEBHOOK_SECRET_GENERIC || process.env.WEBHOOK_SECRET;
  if (!pubKey && !tokenSecret) {
    console.warn(
      "[SendGrid Webhook] WARN: SENDGRID_WEBHOOK_PUBLIC_KEY is unset AND no token secret (WEBHOOK_SECRET_GENERIC/WEBHOOK_SECRET) — webhook will reject everything. Set the public key from the SendGrid dashboard (Settings → Mail Settings → Signed Event Webhook Requests) or configure a shared token secret."
    );
  } else if (pubKey) {
    // Cheap fingerprint so operators can confirm the right key shipped without
    // exposing the key itself (matches the Mailgun signing-key boot log style).
    try {
      const fp = crypto.createHash("sha256").update(pubKey).digest("hex").slice(0, 12);
      console.log(`[SendGrid Webhook] public key loaded fp=${fp}`);
    } catch { /* ignore */ }
  }

  app.post("/api/webhooks/sendgrid", async (req, res) => {
    try {
      const publicKey = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
      const sigHeader = (req.headers["x-twilio-email-event-webhook-signature"] || "") as string;
      const tsHeader = (req.headers["x-twilio-email-event-webhook-timestamp"] || "") as string;

      if (publicKey) {
        // SECURITY (audit 2026-06-10): when a public key is configured the
        // ECDSA signature is AUTHORITATIVE — there is NO token fallback.
        // Previously SENDGRID_ALLOW_TOKEN_FALLBACK let anyone holding the
        // shared WEBHOOK_SECRET forge any event by omitting/corrupting the
        // signature, fully defeating crypto verification (list poisoning,
        // fake delivery/open/bounce events). This mirrors the Mailgun
        // handler, which dropped its API-key fallback for the same reason.
        // Replay window: 10 min like AWS/SES.
        const tsNum = Number(tsHeader);
        if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 600) {
          return res.status(403).json({ error: "Unauthorized - SendGrid timestamp out of window" });
        }
        // SendGrid signs `${timestamp}${raw_request_body}` byte-for-byte.
        // We MUST verify against the raw bytes captured by express.json's
        // `verify` hook in server/index.ts — JSON.stringify(req.body) would
        // normalize whitespace/key-order and break the signature.
        const rawBuf: Buffer | undefined =
          (req as any).rawBody && Buffer.isBuffer((req as any).rawBody)
            ? ((req as any).rawBody as Buffer)
            : typeof (req as any).rawBody === "string"
            ? Buffer.from((req as any).rawBody as string)
            : undefined;
        if (!rawBuf) {
          return res.status(403).json({
            error: "Unauthorized - SendGrid raw body unavailable for signature verification",
          });
        }
        let sigOk = false;
        try {
          const verifier = crypto.createVerify("sha256");
          verifier.update(Buffer.from(tsHeader));
          verifier.update(rawBuf);
          verifier.end();
          // SendGrid public key is PEM-formatted ECDSA
          sigOk = verifier.verify(publicKey, sigHeader, "base64");
        } catch (verifyErr) {
          return res.status(403).json({
            error: `Unauthorized - SendGrid signature verify error: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
          });
        }
        if (!sigOk) {
          return res.status(403).json({ error: "Unauthorized - invalid SendGrid signature" });
        }
      } else if (!validateWebhookToken(req, "generic")) {
        return res.status(403).json({
          error: "Unauthorized - configure SENDGRID_WEBHOOK_PUBLIC_KEY or WEBHOOK_SECRET",
        });
      }

      const events = Array.isArray(req.body) ? req.body : [req.body];
      let processed = 0;
      let suppressedCount = 0;
      let deliveredCount = 0;

      for (const ev of events) {
        const eventType: string = ev?.event || "unknown";
        const recipient: string | undefined = ev?.email;
        const sgEventId: string | undefined = ev?.sg_event_id;
        const sgMessageId: string | undefined = ev?.sg_message_id;

        if (!recipient) continue;

        const dedup = await recordWebhookEventOnce({
          provider: "sendgrid",
          providerEventId: sgEventId,
          eventType,
          rawPayload: ev,
        });
        if (!dedup.isNew) continue;

        let added = false;

        if (eventType === "bounce" || eventType === "dropped") {
          const reason = ev?.reason || ev?.type || "sendgrid_bounce";
          const isHard = ev?.type === "bounce" || /5\.\d\.\d/.test(String(reason));
          if (isHard) {
            added = await safeAddSuppression(recipient, "bounce", "sendgrid-webhook");
            // Mirror to events (audit 2026-05-16). Best-effort message-id lookup.
            try {
              const qi = sgMessageId
                ? (await storage.getQueueItemByProviderMessageId(sgMessageId)) ||
                  (await storage.getQueueItemByProviderMessageId(`<${sgMessageId}>`))
                : undefined;
              await mirrorBounceOrComplaint({
                eventType: "bounced",
                provider: "sendgrid",
                nodeId: qi?.nodeId ?? null,
                sendingDomainId: qi?.sendingDomainId ?? null,
                contactId: qi?.contactId ?? null,
                campaignId: qi?.campaignId ?? null,
                sendQueueId: qi?.id ?? null,
                meta: { source: "sendgrid_webhook", recipient, reason: String(reason), eventType },
              });
            } catch (mirrorErr) {
              console.warn(`[SendGrid Webhook] bounce mirror failed: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
            }
          } else {
            try {
              const tracking = await storage.incrementSoftBounce(recipient, String(reason));
              if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_ESCALATION_THRESHOLD) {
                await storage.escalateBounceToGsl(recipient);
                added = true;
              }
            } catch (sbErr) {
              console.warn(`[SendGrid Webhook] soft-bounce track failed for ${recipient}: ${sbErr instanceof Error ? sbErr.message : String(sbErr)}`);
            }
          }
        } else if (eventType === "spamreport") {
          added = await safeAddSuppression(recipient, "complaint", "sendgrid-webhook");
          try {
            const qi = sgMessageId
              ? (await storage.getQueueItemByProviderMessageId(sgMessageId)) ||
                (await storage.getQueueItemByProviderMessageId(`<${sgMessageId}>`))
              : undefined;
            await mirrorBounceOrComplaint({
              eventType: "complained",
              provider: "sendgrid",
              nodeId: qi?.nodeId ?? null,
              sendingDomainId: qi?.sendingDomainId ?? null,
              contactId: qi?.contactId ?? null,
              campaignId: qi?.campaignId ?? null,
              sendQueueId: qi?.id ?? null,
              meta: { source: "sendgrid_webhook", recipient },
            });
          } catch (mirrorErr) {
            console.warn(`[SendGrid Webhook] complaint mirror failed: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
          }
        } else if (eventType === "unsubscribe" || eventType === "group_unsubscribe") {
          added = await safeAddSuppression(recipient, "unsubscribed", "sendgrid-webhook");
        } else if (eventType === "delivered" && sgMessageId) {
          try {
            const queueItem =
              (await storage.getQueueItemByProviderMessageId(sgMessageId)) ||
              (await storage.getQueueItemByProviderMessageId(`<${sgMessageId}>`));
            if (queueItem && !queueItem.deliveredAt) {
              // T-9.7 round 2 (2026-05-07): full Mailgun parity — single
              // atomic CTE for send_queue → campaigns counter cascade.
              // The previous two-statement form (UPDATE send_queue, then
              // UPDATE campaigns) could permanently desync delivered_count
              // if the process died between the two pool.query calls.
              // Architect flagged this as "fail for 9.7" — fixed now.
              const upd = await pool.query(
                `WITH upd AS (
                   UPDATE send_queue
                      SET delivered_at = NOW(), status = 'delivered'
                    WHERE id = $1 AND delivered_at IS NULL
                    RETURNING campaign_id
                 ),
                 camp AS (
                   UPDATE campaigns
                      SET delivered_count = COALESCE(delivered_count, 0) + 1
                     FROM upd
                    WHERE campaigns.id = upd.campaign_id
                    RETURNING upd.campaign_id
                 )
                 SELECT campaign_id FROM upd`,
                [queueItem.id]
              );
              if (upd.rowCount && upd.rowCount > 0) {
                deliveredCount++;
                const cid = upd.rows[0]?.campaign_id;
                // T-H8: route through resilient writer (parity with Mailgun)
                await writeEvent(
                  `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
                   VALUES ('delivered','sendgrid',$1,$2,$3,$4,$5,NOW(),$6)`,
                  [
                    queueItem.nodeId || null,
                    queueItem.sendingDomainId || null,
                    queueItem.contactId || null,
                    queueItem.campaignId || null,
                    queueItem.id,
                    JSON.stringify({ source: "sendgrid_webhook", recipient }),
                  ],
                  `sendgrid:delivered:${queueItem.id}`
                );
              }
            }
          } catch (err) {
            console.warn(`[SendGrid Webhook] delivered handler failed for ${recipient}: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else if ((eventType === "open" || eventType === "click") && sgMessageId) {
          try {
            const queueItem =
              (await storage.getQueueItemByProviderMessageId(sgMessageId)) ||
              (await storage.getQueueItemByProviderMessageId(`<${sgMessageId}>`));
            if (queueItem) {
              const mappedType = eventType === "open" ? "opened" : "clicked";
              // T-H8: resilient writer (parity with Mailgun)
              await writeEvent(
                `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
                 VALUES ($1,'sendgrid',$2,$3,$4,$5,$6,NOW(),$7)`,
                [
                  mappedType,
                  queueItem.nodeId || null,
                  queueItem.sendingDomainId || null,
                  queueItem.contactId || null,
                  queueItem.campaignId || null,
                  queueItem.id,
                  JSON.stringify({
                    source: "sendgrid_webhook",
                    url: ev?.url || undefined,
                    ua: ev?.useragent || undefined,
                    // 2026-05-22: stamp openSource on 'opened' so P2 probe
                    // does not false-fire. SendGrid exposes useragent on
                    // some opens, but classification still happens on the
                    // pixel path — webhook opens are 'machine' by default
                    // (provider-confirmed, no end-recipient engagement).
                    ...(mappedType === "opened" ? { openSource: "machine" } : {}),
                  }),
                ],
                `sendgrid:${mappedType}:${queueItem.id}`
              );
            }
          } catch (evtErr) {
            console.warn(`[SendGrid Webhook] ${eventType} record failed for ${recipient}: ${evtErr instanceof Error ? evtErr.message : String(evtErr)}`);
          }
        }

        if (added) suppressedCount++;
        processed++;
      }

      return res.json({ status: "processed", count: processed, suppressed: suppressedCount, delivered: deliveredCount });
    } catch (error) {
      console.error("[SendGrid Webhook] error:", error);
      res.status(500).json({ error: "SendGrid webhook processing failed" });
    }
  });
};
