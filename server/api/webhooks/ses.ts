import type { Express, Request, Response, NextFunction } from "express";
import express from "express";
import { recordWebhookEventOnce } from "../../utils/webhook-dedup";
import type { WebhookContext, MountFn } from "./shared";
import { SOFT_BOUNCE_ESCALATION_THRESHOLD } from "../../utils/bounce-thresholds";
import { mirrorBounceOrComplaint } from "../../utils/event-mirror";

/**
 * SNS sends notifications with Content-Type: text/plain by default,
 * which means Express's app-level express.json() does NOT parse them.
 * This middleware parses the raw body as text, then JSON.parses it into req.body.
 * It is a no-op if a previous middleware (e.g. express.json()) already parsed
 * the body into an object.
 */
const snsBodyParser = [
  express.text({ type: "*/*", limit: "5mb" }),
  (req: Request, _res: Response, next: NextFunction) => {
    if (typeof req.body === "string" && req.body.length > 0) {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        // Leave as string; downstream handler will respond appropriately.
      }
    }
    next();
  },
];

/**
 * Amazon SES SNS Notification Handler
 * SECURITY: Requires SES_WEBHOOK_ENABLED=true, SNS signature verification,
 * and optional SES_TOPIC_ARN (required to enable subscription auto-confirm).
 *
 * IMPORTANT: SES will only publish Delivery/Bounce/Complaint events to this
 * endpoint when:
 *   1) SES_CONFIGURATION_SET env var is set on the sender (so the
 *      X-SES-CONFIGURATION-SET header is added by providers/ses.ts), AND
 *   2) That same Configuration Set has an SNS event destination on AWS, AND
 *   3) The SNS subscription pointing at /api/webhooks/ses is in
 *      "Confirmed" state (auto-handled below when SES_TOPIC_ARN matches).
 */
export const mountSesWebhook: MountFn = (app: Express, ctx: WebhookContext) => {
  const { storage, pool, helpers } = ctx;
  const { safeAddSuppression } = helpers;

  app.post("/api/webhooks/ses", ...snsBodyParser, async (req, res) => {
    try {
      if (process.env.SES_WEBHOOK_ENABLED !== "true") {
        console.warn("SES webhook disabled - set SES_WEBHOOK_ENABLED=true to enable");
        return res.status(403).json({ error: "SES webhooks not enabled" });
      }

      const { verifySnsSignature } = await import("../../utils/sns-verify");
      const sigResult = await verifySnsSignature(req.body);
      if (!sigResult.valid) {
        if (process.env.SNS_SIGNATURE_ENFORCE !== "false") {
          console.warn(`SES webhook rejected: ${sigResult.error}`);
          return res.status(403).json({ error: "SNS signature verification failed" });
        }
        console.warn(
          `SES webhook: signature invalid but enforcement disabled — ${sigResult.error}`
        );
      }

      // Idempotency: dedup ALL SNS messages (including SubscriptionConfirmation) by MessageId
      const snsMessageId: string | undefined = req.body.MessageId;
      const sesDedup = await recordWebhookEventOnce({
        provider: "ses",
        providerEventId: snsMessageId,
        eventType: req.body.Type || "Notification",
        rawPayload: req.body,
      });
      if (!sesDedup.isNew) {
        console.log(
          `[SES Webhook] duplicate SNS MessageId=${snsMessageId} type=${req.body.Type} — skipped`
        );
        return res.json({ status: "duplicate", messageId: snsMessageId });
      }

      if (req.body.Type === "SubscriptionConfirmation") {
        const subscribeUrl: string | undefined = req.body.SubscribeURL;
        const incomingTopicArn: string | undefined = req.body.TopicArn;
        const expectedArn = process.env.SES_TOPIC_ARN;
        console.log(
          "SES SNS SubscriptionConfirmation received. TopicArn=",
          incomingTopicArn,
          " SubscribeURL=",
          subscribeUrl
        );

        // Audit fix C3 (2026-05-21): regex-only check accepted attacker hostnames like
        //   https://sns.attacker.com.amazonaws.com/...  (suffix-look-alike) or
        //   https://sns.us-east-1.amazonaws.com.evil.tld/  (string contains)
        // Tightened to exact-hostname match using URL parsing so neither bypass works.
        // Regression: script/test-batch1-security-hardening.ts assertion [SES-SSRF].
        let subUrlHost: string | null = null;
        try {
          if (subscribeUrl) subUrlHost = new URL(subscribeUrl).hostname;
        } catch { subUrlHost = null; }
        if (
          !subscribeUrl ||
          !subUrlHost ||
          !/^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(subUrlHost) ||
          !subscribeUrl.startsWith("https://")
        ) {
          console.warn(
            "SES SNS: Refusing to auto-confirm — SubscribeURL hostname is not exactly sns.<region>.amazonaws.com over HTTPS"
          );
          return res.json({ status: "subscription_confirmation_logged_only" });
        }
        if (!expectedArn) {
          console.warn(
            "SES SNS: SES_TOPIC_ARN env var not set — not auto-confirming. Visit SubscribeURL manually."
          );
          return res.json({ status: "subscription_confirmation_logged_only" });
        }
        if (incomingTopicArn !== expectedArn) {
          console.warn(
            `SES SNS: TopicArn mismatch (got ${incomingTopicArn}, expected ${expectedArn}) — refusing auto-confirm.`
          );
          return res.status(403).json({ error: "TopicArn mismatch" });
        }

        try {
          const confirmRes = await fetch(subscribeUrl, { method: "GET" });
          console.log(
            `SES SNS: Auto-confirmed subscription, AWS responded ${confirmRes.status}`
          );
          return res.json({ status: "subscription_confirmed", awsStatus: confirmRes.status });
        } catch (e) {
          console.error(
            "SES SNS: Auto-confirm fetch failed:",
            e instanceof Error ? e.message : String(e)
          );
          return res
            .status(500)
            .json({ status: "subscription_confirmation_logged_only", error: "fetch_failed" });
        }
      }

      const expectedTopicArn = process.env.SES_TOPIC_ARN;
      if (expectedTopicArn && req.body.TopicArn !== expectedTopicArn) {
        console.warn(
          `SES webhook rejected: TopicArn mismatch (expected ${expectedTopicArn}, got ${req.body.TopicArn})`
        );
        return res.status(403).json({ error: "Invalid TopicArn" });
      }

      // Parse SNS notification safely
      let message: any;
      try {
        message =
          typeof req.body.Message === "string" ? JSON.parse(req.body.Message) : req.body;
      } catch {
        console.error("SES Webhook: Failed to parse SNS message");
        return res.status(400).json({ error: "Invalid SNS message format" });
      }

      const notificationType = message.notificationType || message.eventType;
      let processed = 0;

      // Look up queue item from SES message-id (same lookup as Delivery branch)
      // so bounce/complaint event-mirror rows carry campaign/domain/node FK.
      // Tolerated to fail — webhook handler must never 500 on lookup miss.
      const sesMessageId: string | undefined = message.mail?.messageId;
      async function lookupQueueBySesMessageId() {
        if (!sesMessageId) return undefined;
        return storage.getQueueItemByProviderMessageId(sesMessageId);
      }

      if (notificationType === "Bounce" && message.bounce?.bounceType === "Permanent") {
        const recipients = message.bounce?.bouncedRecipients || [];
        const qi = await lookupQueueBySesMessageId();
        for (const recipient of recipients) {
          if (recipient.emailAddress) {
            const added = await safeAddSuppression(
              recipient.emailAddress,
              "bounce",
              "ses-webhook"
            );
            if (added) {
              console.log(
                `SES Webhook: Suppressed ${recipient.emailAddress} (permanent bounce)`
              );
              processed++;
            }
            // Mirror to events (audit 2026-05-16)
            try {
              await mirrorBounceOrComplaint({
                eventType: "bounced",
                provider: "ses",
                nodeId: qi?.nodeId ?? null,
                sendingDomainId: qi?.sendingDomainId ?? null,
                contactId: qi?.contactId ?? null,
                campaignId: qi?.campaignId ?? null,
                sendQueueId: qi?.id ?? null,
                meta: {
                  source: "ses_webhook",
                  recipient: recipient.emailAddress,
                  bounceType: "Permanent",
                  bounceSubType: message.bounce?.bounceSubType || null,
                  diagnostic: recipient.diagnosticCode || null,
                },
              });
            } catch (mirrorErr) {
              console.warn(`SES Webhook: bounce mirror failed: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
            }
          }
        }
      } else if (notificationType === "Bounce" && message.bounce?.bounceType === "Transient") {
        const recipients = message.bounce?.bouncedRecipients || [];
        for (const recipient of recipients) {
          if (recipient.emailAddress) {
            try {
              const tracking = await storage.incrementSoftBounce(
                recipient.emailAddress,
                message.bounce?.bounceSubType || "General"
              );
              console.log(
                `SES Webhook: Soft bounce tracked for ${recipient.emailAddress} (count: ${tracking.consecutiveSoftBounces})`
              );
              if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_ESCALATION_THRESHOLD && !tracking.escalatedToGsl) {
                const added = await safeAddSuppression(
                  recipient.emailAddress,
                  "bounce",
                  "ses-webhook-soft-escalation"
                );
                if (added) {
                  console.log(
                    `SES Webhook: Soft bounce escalated to GSL for ${recipient.emailAddress} (${tracking.consecutiveSoftBounces} consecutive)`
                  );
                  processed++;
                }
              }
            } catch (err) {
              console.warn(
                `SES Webhook: Failed to track soft bounce for ${recipient.emailAddress}: ${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
        }
      } else if (notificationType === "Complaint") {
        const recipients = message.complaint?.complainedRecipients || [];
        const qi = await lookupQueueBySesMessageId();
        for (const recipient of recipients) {
          if (recipient.emailAddress) {
            const added = await safeAddSuppression(
              recipient.emailAddress,
              "complaint",
              "ses-webhook"
            );
            if (added) {
              console.log(`SES Webhook: Suppressed ${recipient.emailAddress} (complaint)`);
              processed++;
            }
            try {
              await mirrorBounceOrComplaint({
                eventType: "complained",
                provider: "ses",
                nodeId: qi?.nodeId ?? null,
                sendingDomainId: qi?.sendingDomainId ?? null,
                contactId: qi?.contactId ?? null,
                campaignId: qi?.campaignId ?? null,
                sendQueueId: qi?.id ?? null,
                meta: {
                  source: "ses_webhook",
                  recipient: recipient.emailAddress,
                  feedbackType: message.complaint?.complaintFeedbackType || null,
                },
              });
            } catch (mirrorErr) {
              console.warn(`SES Webhook: complaint mirror failed: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
            }
          }
        }
      } else if (notificationType === "Delivery") {
        const recipients = message.delivery?.recipients || [];
        for (const emailAddr of recipients) {
          const sesMessageId = message.mail?.messageId;
          if (sesMessageId) {
            try {
              const queueItem = await storage.getQueueItemByProviderMessageId(sesMessageId);
              if (queueItem && !queueItem.deliveredAt) {
                // Audit fix #6 (Qwen3-Max 2026-05-13): single-CTE atomic update
                // mirrors mailgun/sendgrid handlers — eliminates the window where
                // send_queue.delivered_at is set but campaigns.delivered_count is
                // not (process crash between two pool.query calls would
                // permanently undercount delivered_count).
                const updateResult = await pool.query(
                  `WITH q AS (
                     UPDATE send_queue
                        SET delivered_at = NOW(), status = 'delivered'
                      WHERE id = $1 AND delivered_at IS NULL
                      RETURNING campaign_id
                   ),
                   c AS (
                     UPDATE campaigns
                        SET delivered_count = COALESCE(delivered_count, 0) + 1
                      WHERE id = (SELECT campaign_id FROM q WHERE campaign_id IS NOT NULL)
                      RETURNING id
                   )
                   SELECT (SELECT campaign_id FROM q) AS campaign_id`,
                  [queueItem.id]
                );
                if (updateResult.rowCount && updateResult.rowCount > 0 && updateResult.rows[0]?.campaign_id) {
                  // Record the delivered event for parity with Mailgun handler
                  try {
                    await pool.query(
                      `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
                       VALUES ('delivered', 'ses', $1, $2, $3, $4, $5, NOW(), $6)`,
                      [
                        queueItem.nodeId || null,
                        queueItem.sendingDomainId || null,
                        queueItem.contactId || null,
                        queueItem.campaignId || null,
                        queueItem.id,
                        JSON.stringify({ source: "ses_webhook", recipient: emailAddr }),
                      ]
                    );
                  } catch (evtErr) {
                    console.warn(
                      `SES Webhook: Failed to record delivered event for ${emailAddr}: ${
                        evtErr instanceof Error ? evtErr.message : String(evtErr)
                      }`
                    );
                  }
                  console.log(
                    `SES Webhook: Delivery confirmed for ${emailAddr} (messageId: ${sesMessageId})`
                  );
                  processed++;
                }
              }
            } catch (err) {
              console.warn(
                `SES Webhook: Failed to update deliveredAt for ${emailAddr}: ${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
        }
      }

      return res.json({ status: "processed", suppressed: processed });
    } catch (error) {
      console.error("SES Webhook error:", error);
      res.status(500).json({ error: "SES webhook processing failed" });
    }
  });
};
