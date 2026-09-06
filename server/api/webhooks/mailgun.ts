import type { Express } from "express";
import crypto from "crypto";
import { recordWebhookEventOnce } from "../../utils/webhook-dedup";
import { writeEvent } from "../../utils/event-writer";
import type { WebhookContext, MountFn } from "./shared";
import { SOFT_BOUNCE_ESCALATION_THRESHOLD } from "../../utils/bounce-thresholds";
import { mirrorBounceOrComplaint } from "../../utils/event-mirror";

/**
 * Mailgun Webhook Handler
 * Verifies HMAC-SHA256 signature using MAILGUN_WEBHOOK_SIGNING_KEY (the dedicated
 * HTTP webhook signing key from the Mailgun dashboard). Falls back to WEBHOOK_SECRET
 * token validation only when no signing key is configured at all. Handles delivered,
 * opened, clicked, failed (perm + temp), complained, and unsubscribed events.
 * Updates send_queue.delivered_at and emits events rows.
 *
 * NOTE: We deliberately do NOT fall back to MAILGUN_API_KEY. Mailgun deprecated
 * using the API key as the HMAC signing key in 2020 — live Mailgun events are
 * signed with the dedicated webhook signing key, so an API-key fallback would
 * never validate a real event; it would only let a misconfigured deploy *appear*
 * configured while silently 403'ing every real webhook (this is the exact failure
 * mode that hid the May 2026 outage).
 */
export const mountMailgunWebhook: MountFn = (app: Express, ctx: WebhookContext) => {
  const { storage, pool, helpers } = ctx;
  const { validateWebhookToken, safeAddSuppression } = helpers;

  // Boot-time check: if the dedicated signing key is unset, log loudly so a
  // future misconfiguration is obvious in `pm2 logs` / startup output instead
  // of silently rotting behind a permanent 403.
  if (!process.env.MAILGUN_WEBHOOK_SIGNING_KEY) {
    console.warn(
      "[Mailgun Webhook] WARN: MAILGUN_WEBHOOK_SIGNING_KEY is unset. " +
        "Live Mailgun events will 403 (HMAC cannot be verified). " +
        "Set the HTTP webhook signing key from Mailgun dashboard → Sending → Webhooks. " +
        "MAILGUN_API_KEY is NOT a valid fallback (deprecated by Mailgun in 2020)."
    );
  }

  app.post("/api/webhooks/mailgun", async (req, res) => {
    try {
      // T-B4 hardening:
      // - When MAILGUN_WEBHOOK_SIGNING_KEY is set we REQUIRE a valid HMAC
      //   signature. Token-fallback is no longer accepted in this branch
      //   (a leaked token would otherwise allow full webhook spoofing).
      // - Token fallback is still allowed when no signing key is configured
      //   (greenfield setup), or when MAILGUN_ALLOW_TOKEN_FALLBACK=true is
      //   set explicitly (escape hatch for incident recovery).
      // - HMAC compare is now timing-safe.
      // - Replay window: signature timestamps older than 5 minutes are
      //   rejected to prevent capture-and-replay attacks.
      // - Task #15 (2026-05-09): removed `|| MAILGUN_API_KEY` fallback. The
      //   API key has not been a valid HMAC signing key since 2020; the
      //   fallback only let misconfiguration look correct while silently
      //   rejecting every live event.
      const mailgunSigningKey = process.env.MAILGUN_WEBHOOK_SIGNING_KEY;
      const allowTokenFallback = process.env.MAILGUN_ALLOW_TOKEN_FALLBACK === "true";
      if (mailgunSigningKey && req.body?.signature) {
        const sig = req.body.signature;
        const tsNum = Number(sig.timestamp);
        if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) {
          return res
            .status(403)
            .json({ error: "Unauthorized - Mailgun signature timestamp out of window" });
        }
        const hmac = crypto.createHmac("sha256", mailgunSigningKey);
        hmac.update(`${sig.timestamp}${sig.token}`);
        const digest = hmac.digest("hex");
        const expected = Buffer.from(digest, "hex");
        const provided = Buffer.from(String(sig.signature || ""), "hex");
        const sigOk =
          expected.length === provided.length &&
          crypto.timingSafeEqual(expected, provided);
        if (!sigOk) {
          if (!(allowTokenFallback && validateWebhookToken(req, "mailgun"))) {
            return res
              .status(403)
              .json({ error: "Unauthorized - invalid Mailgun signature" });
          }
          console.warn(
            `[Mailgun Webhook] HMAC signature INVALID — accepting via MAILGUN_ALLOW_TOKEN_FALLBACK fallback (insecure, disable in prod)`
          );
        }
      } else if (mailgunSigningKey) {
        // Signing key configured but no signature on request — strict reject
        if (!(allowTokenFallback && validateWebhookToken(req, "mailgun"))) {
          return res
            .status(403)
            .json({ error: "Unauthorized - missing Mailgun signature" });
        }
        console.warn(
          `[Mailgun Webhook] missing signature — accepting via MAILGUN_ALLOW_TOKEN_FALLBACK fallback (insecure, disable in prod)`
        );
      } else if (!validateWebhookToken(req, "mailgun")) {
        return res
          .status(403)
          .json({ error: "Unauthorized - configure MAILGUN_WEBHOOK_SIGNING_KEY or WEBHOOK_SECRET" });
      }

      const eventData = req.body["event-data"] || req.body;
      const event = eventData.event || req.body.event;
      const recipient = eventData.recipient || req.body.recipient;

      if (!recipient) {
        return res.status(400).json({ error: "No recipient in webhook data" });
      }

      // Idempotency: dedup by Mailgun's stable event id. The previous
      // `|| req.body.signature.token` fallback was actively harmful — the
      // signature token is per-REQUEST, so a genuine Mailgun retry (same
      // event, missing id) got a fresh token and was double-processed, while
      // recordWebhookEventOnce already fails-open on a missing id. When id is
      // absent we derive a RETRY-STABLE composite from the event's own fields
      // (never the per-request token).
      const mgEventId: string | undefined =
        eventData.id ||
        (event && recipient && eventData.timestamp
          ? `mg-composite:${event}:${recipient}:${eventData.timestamp}`
          : undefined);
      const mgDedup = await recordWebhookEventOnce({
        provider: "mailgun",
        providerEventId: mgEventId,
        eventType: event || "unknown",
        rawPayload: req.body,
      });
      if (!mgDedup.isNew) {
        console.log(
          `[Mailgun Webhook] duplicate event id=${mgEventId} type=${event} — skipped`
        );
        return res.json({ status: "duplicate", eventId: mgEventId });
      }

      let added = false;
      let delivered = 0;
      // Look up the queue item from the Mailgun Message-ID so bounce /
      // complaint event-mirror rows carry the right campaign/domain/node FK.
      // Tolerated to fail — webhook handler must never 500 on a lookup miss.
      async function lookupQueueByMgMessageId() {
        const mgMessageId =
          eventData.message?.headers?.["message-id"] || eventData["message-id"];
        if (!mgMessageId) return undefined;
        const cleanId = String(mgMessageId).replace(/^<|>$/g, "");
        return (
          (await storage.getQueueItemByProviderMessageId(cleanId)) ||
          (await storage.getQueueItemByProviderMessageId(`<${cleanId}>`)) ||
          (await storage.getQueueItemByProviderMessageId(String(mgMessageId)))
        );
      }
      if (event === "failed" && eventData.severity === "permanent") {
        added = await safeAddSuppression(recipient, "bounce", "mailgun-webhook");
        if (added) console.log(`Mailgun Webhook: Suppressed ${recipient} (permanent failure)`);
        // Mirror bounce into events table (audit 2026-05-16 — events.bounced
        // had 0 rows vs 93,976 send_queue.failed in 3d, breaking dashboards)
        try {
          const qi = await lookupQueueByMgMessageId();
          await mirrorBounceOrComplaint({
            eventType: "bounced",
            provider: "mailgun",
            nodeId: qi?.nodeId ?? null,
            sendingDomainId: qi?.sendingDomainId ?? null,
            contactId: qi?.contactId ?? null,
            campaignId: qi?.campaignId ?? null,
            sendQueueId: qi?.id ?? null,
            meta: {
              source: "mailgun_webhook",
              recipient,
              severity: "permanent",
              reason: eventData["delivery-status"]?.message || eventData.reason || "permanent_failure",
            },
          });
        } catch (mirrorErr) {
          console.warn(`[Mailgun Webhook] bounce mirror failed: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
        }
      } else if (event === "failed" && eventData.severity === "temporary") {
        try {
          const reason = eventData["delivery-status"]?.message || "mailgun_temporary_failure";
          const tracking = await storage.incrementSoftBounce(recipient, reason);
          if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_ESCALATION_THRESHOLD) {
            await storage.escalateBounceToGsl(recipient);
            added = true;
            console.log(
              `Mailgun Webhook: Suppressed ${recipient} (${tracking.consecutiveSoftBounces} consecutive soft bounces → GSL)`
            );
          } else {
            console.log(
              `Mailgun Webhook: Soft bounce #${tracking.consecutiveSoftBounces} for ${recipient}`
            );
          }
        } catch (sbErr) {
          console.warn(
            `Mailgun Webhook: Soft bounce tracking failed for ${recipient}: ${
              sbErr instanceof Error ? sbErr.message : String(sbErr)
            }`
          );
        }
      } else if (event === "complained") {
        added = await safeAddSuppression(recipient, "complaint", "mailgun-webhook");
        if (added) console.log(`Mailgun Webhook: Suppressed ${recipient} (complaint)`);
        try {
          const qi = await lookupQueueByMgMessageId();
          await mirrorBounceOrComplaint({
            eventType: "complained",
            provider: "mailgun",
            nodeId: qi?.nodeId ?? null,
            sendingDomainId: qi?.sendingDomainId ?? null,
            contactId: qi?.contactId ?? null,
            campaignId: qi?.campaignId ?? null,
            sendQueueId: qi?.id ?? null,
            meta: { source: "mailgun_webhook", recipient },
          });
        } catch (mirrorErr) {
          console.warn(`[Mailgun Webhook] complaint mirror failed: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
        }
      } else if (event === "unsubscribed") {
        added = await safeAddSuppression(recipient, "unsubscribed", "mailgun-webhook");
        if (added) console.log(`Mailgun Webhook: Suppressed ${recipient} (unsubscribed)`);
      } else if (event === "delivered") {
        const mgMessageId =
          eventData.message?.headers?.["message-id"] || eventData["message-id"];
        if (mgMessageId) {
          try {
            const cleanId = mgMessageId.replace(/^<|>$/g, "");
            const queueItem =
              (await storage.getQueueItemByProviderMessageId(cleanId)) ||
              (await storage.getQueueItemByProviderMessageId(`<${cleanId}>`)) ||
              (await storage.getQueueItemByProviderMessageId(mgMessageId));
            if (queueItem && !queueItem.deliveredAt) {
              // T-9.7 #3 (2026-05-07): single atomic CTE for the
              // send_queue → campaigns counter cascade. Previously two
              // sequential pool.query calls — a process crash between them
              // permanently desynced campaigns.delivered_count from the
              // queue state. CTE guarantees both updates land or neither.
              const updateResult = await pool.query(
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
              if (updateResult.rowCount && updateResult.rowCount > 0) {
                const campaignId = updateResult.rows[0]?.campaign_id;
                // T-H8: route through resilient writer (retry + bounded queue)
                await writeEvent(
                  `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
                   VALUES ('delivered', 'mailgun', $1, $2, $3, $4, $5, NOW(), $6)`,
                  [
                    queueItem.nodeId || null,
                    queueItem.sendingDomainId || null,
                    queueItem.contactId || null,
                    queueItem.campaignId || null,
                    queueItem.id,
                    JSON.stringify({ source: "mailgun_webhook", recipient }),
                  ],
                  `mailgun:delivered:${queueItem.id}`
                );
                console.log(`Mailgun Webhook: Delivery confirmed for ${recipient}`);
                delivered++;
              }
            }
          } catch (err) {
            console.warn(
              `Mailgun Webhook: Failed to update deliveredAt for ${recipient}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }
      }

      if (event === "opened" || event === "clicked") {
        const mgMessageId =
          eventData.message?.headers?.["message-id"] || eventData["message-id"];
        if (mgMessageId) {
          try {
            const cleanId = mgMessageId.replace(/^<|>$/g, "");
            const queueItem =
              (await storage.getQueueItemByProviderMessageId(cleanId)) ||
              (await storage.getQueueItemByProviderMessageId(`<${cleanId}>`)) ||
              (await storage.getQueueItemByProviderMessageId(mgMessageId));
            if (queueItem) {
              const eventType = event === "opened" ? "opened" : "clicked";
              // T-H8: resilient write (retry + queue, never silently dropped)
              await writeEvent(
                `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
                 VALUES ($1, 'mailgun', $2, $3, $4, $5, $6, NOW(), $7)`,
                [
                  eventType,
                  queueItem.nodeId || null,
                  queueItem.sendingDomainId || null,
                  queueItem.contactId || null,
                  queueItem.campaignId || null,
                  queueItem.id,
                  JSON.stringify({
                    source: "mailgun_webhook",
                    url: eventData.url || undefined,
                    // 2026-05-22: stamp openSource on 'opened' so the P2
                    // probe (events.meta.openSource missing < 5%) does not
                    // false-fire on provider-pixel webhooks. Mailgun's own
                    // pixel firing semantically matches 'machine' (delivery
                    // confirmed but no recipient UA captured — same bucket
                    // as Gmail Image Proxy). Bot-detection grading is owned
                    // by our pixel path; this is meta only.
                    ...(eventType === "opened" ? { openSource: "machine" } : {}),
                  }),
                ],
                `mailgun:${eventType}:${queueItem.id}`
              );
            }
          } catch (evtErr) {
            console.warn(
              `Mailgun Webhook: Failed to record ${event} for ${recipient}: ${
                evtErr instanceof Error ? evtErr.message : String(evtErr)
              }`
            );
          }
        }
      }

      return res.json({ status: "processed", suppressed: added ? 1 : 0, delivered });
    } catch (error) {
      console.error("Mailgun Webhook error:", error);
      res.status(500).json({ error: "Mailgun webhook processing failed" });
    }
  });
};
