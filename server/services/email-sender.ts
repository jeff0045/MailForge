import { storage } from "../storage";
import { isContactEligibleForCampaign } from "../utils/campaign-contact-eligibility";
import { log } from "../index";
import { getProvider, type EmailMessage, type SendResult } from "../providers";
import type { Node, SendingDomain, Contact, Campaign, Template, SendQueue } from "@shared/schema";
import { getWarmupDailyLimit } from "@shared/schema";
import { routingEngine, type RoutingDecision } from "./routing-engine";
import { UniversalInjectionEngine, type TranslationsConfig } from "./localization";
// B-AUDIT-2026-05-22 (round 3): hoisted from inside sendEmail / handleSendResult
// (was `await import(...)` on every per-recipient call). Module resolution
// adds latency to the inner send loop.
import { generateUnsubscribeToken } from "../utils/unsubscribe-token";
import { finalizeDelivered } from "./dispatch-finalizer";
// B-PROMO 2026-05-22: per-recipient sent feed (fire-and-forget).
import { recordPromotionSendAsync } from "./promotion-recorder";

export interface SendEmailOptions {
  queueItemId: number;
  contact: Contact;
  campaign: Campaign;
  template: Template | null;
  node: Node;
  domain: SendingDomain;
}

export class EmailSender {
  async sendEmail(options: SendEmailOptions): Promise<SendResult> {
    const { queueItemId, contact, campaign, template, node, domain } = options;

    const suppression = await storage.getSuppression(contact.email.toLowerCase());
    if (suppression && (suppression.isGlobal || ["bounce", "complaint"].includes(suppression.reason || ""))) {
      const result: SendResult = {
        success: false,
        error: `Late-stage suppression: ${suppression.reason}`,
        provider: node.type,
        timestamp: new Date(),
      };
      await storage.updateQueueItem(queueItemId, { status: "failed", error: result.error });
      return result;
    }

    await storage.updateQueueItem(queueItemId, { status: "sending" });

    const provider = getProvider(node);
    if (!provider) {
      const result: SendResult = {
        success: false,
        error: `Unknown provider type: ${node.type}`,
        provider: node.type,
        timestamp: new Date(),
      };
      await this.handleSendResult(queueItemId, result, contact, campaign, node, domain);
      return result;
    }

    // Build message with Universal Injection Engine
    const message = await this.buildMessage(contact, campaign, template, domain);

    const result = await provider.send(message, { node, domain });

    await this.handleSendResult(queueItemId, result, contact, campaign, node, domain);

    // B-PROMO 2026-05-22: record to Promotions Feed on success. Fire-and-
    // forget — never blocks the send or fails the dispatch on a feed-write
    // error. The recorded body is the rendered HTML that actually left
    // here (post-injection, post-tracking), matching what the recipient
    // received.
    if (result.success) {
      recordPromotionSendAsync({
        sendQueueId: queueItemId,
        campaignId: campaign.id,
        templateId: campaign.templateId ?? null,
        brandId: contact.brandId ?? campaign.brandId ?? null,
        nodeId: node.id,
        contactId: contact.id,
        recipientEmail: contact.email,
        fromEmail: message.from,
        subject: message.subject,
        htmlBody: message.html ?? null,
        textBody: message.text ?? null,
        provider: result.provider,
        providerMessageId: result.messageId ?? null,
      });
    }

    return result;
  }

  private async buildMessage(
    contact: Contact,
    campaign: Campaign,
    template: Template | null,
    domain: SendingDomain
  ): Promise<EmailMessage> {
    let appDomain = domain.domain;
    if (process.env.APP_BASE_URL) {
      try {
        const raw = process.env.APP_BASE_URL;
        const urlStr = raw.startsWith('http') ? raw : `https://${raw}`;
        appDomain = new URL(urlStr).hostname;
      } catch {}
    }
    
    const brandIdForUnsubscribe = contact.brandId || campaign.brandId;
    const token = generateUnsubscribeToken(contact.id, brandIdForUnsubscribe);
    const unsubscribeUrl = brandIdForUnsubscribe
      ? `https://${appDomain}/api/unsubscribe/${contact.id}/${brandIdForUnsubscribe}?t=${token}`
      : `https://${appDomain}/api/unsubscribe/${contact.id}?t=${token}`;

    // Initialize the Universal Injection Engine
    const engine = new UniversalInjectionEngine();
    engine.setAppDomain(appDomain);

    // Set contact context (with id for RFC 8058 compliant unsubscribe links)
    // Include brandId for per-brand unsubscribe links
    engine.setContact({
      id: contact.id,
      email: contact.email,
      firstName: contact.firstName || undefined,
      lastName: contact.lastName || undefined,
      language: contact.language || undefined,
      country: contact.country || undefined,
      brandId: contact.brandId || campaign.brandId || undefined,
    });

    // Fetch brand data if campaign has a brandId
    if (campaign.brandId) {
      const brand = await storage.getBrand(campaign.brandId);
      if (brand) {
        // Merge translations: template.translations override brand.translations
        // Priority: Template translations (from ZIP imports) > Brand translations
        let effectiveTranslations: TranslationsConfig = {};
        
        // Start with brand translations
        if (brand.translations) {
          try {
            effectiveTranslations = typeof brand.translations === 'string'
              ? JSON.parse(brand.translations)
              : brand.translations as TranslationsConfig;
          } catch (e) {
            console.error("[email-sender] Error parsing brand translations:", e);
          }
        }
        
        // Deep-merge template translations on top (template overrides brand per-key, per-language)
        if (template?.translations) {
          try {
            const templateTranslations = typeof template.translations === 'string'
              ? JSON.parse(template.translations)
              : template.translations as TranslationsConfig;
            for (const [lang, keys] of Object.entries(templateTranslations)) {
              if (!effectiveTranslations[lang]) {
                effectiveTranslations[lang] = keys as Record<string, string>;
              } else {
                effectiveTranslations[lang] = { ...effectiveTranslations[lang], ...(keys as Record<string, string>) };
              }
            }
          } catch (e) {
            console.error("[email-sender] Error parsing template translations:", e);
          }
        }

        // Parse template metadata for per-brand hero images (from ZIP import)
        let templateBrandHeroImages: Record<string, string> | undefined;
        if (template?.metadata) {
          try {
            const metadata = typeof template.metadata === 'string'
              ? JSON.parse(template.metadata)
              : template.metadata as { brand_hero_images?: Record<string, string> };
            templateBrandHeroImages = metadata.brand_hero_images;
          } catch (e) {
            // B-AUDIT-2026-05-22: was empty `catch {}` — silent metadata
            // corruption meant brand hero images would just disappear with
            // no signal. Log structured so dashboards can alarm on it.
            console.warn(`[email-sender] template metadata JSON.parse failed (templateId=${template?.id}): ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        // Determine hero image URL with full fallback chain
        // Priority: campaign override > template per-brand map > brand setting > template global fallback
        let campaignHeroImage: string | undefined = undefined;
        if (campaign.heroImageStrategy === "per_brand" && campaign.brandHeroImages) {
          const brandHeroImages = typeof campaign.brandHeroImages === 'string'
            ? JSON.parse(campaign.brandHeroImages)
            : campaign.brandHeroImages as Record<string, string>;
          campaignHeroImage = brandHeroImages[brand.name] || undefined;
        } else if (campaign.heroImageStrategy === "global" && campaign.heroImageUrl) {
          campaignHeroImage = campaign.heroImageUrl;
        }

        // Fallback: template per-brand hero images from ZIP metadata
        const templateBrandHero = templateBrandHeroImages?.[brand.name];

        engine.setBrand({
          id: brand.id,
          name: brand.name,
          websiteUrl: brand.websiteUrl || undefined,
          logoUrl: brand.logoUrl || undefined,
          heroImageUrl: campaignHeroImage || templateBrandHero || brand.heroImageUrl || undefined,
          primaryColor: brand.primaryColor || undefined,
          secondaryColor: brand.secondaryColor || undefined,
          ctaColor: brand.ctaColor || undefined,
          footerLogoUrl: brand.footerLogoUrl || undefined,
          ctaUrl: (brand as any).ctaUrl || undefined,
          translations: effectiveTranslations,
        });
      }
    } else if (template?.translations) {
      try {
        const templateTranslations = typeof template.translations === 'string'
          ? JSON.parse(template.translations)
          : template.translations as TranslationsConfig;
        engine.setTranslations(templateTranslations);
      } catch (e) {
        console.error("[email-sender] Error parsing template translations:", e);
      }
    }

    // Set campaign context with promo codes
    engine.setCampaign({
      promoCode: (campaign as any).promoCode || undefined,
      promoCode2: (campaign as any).promoCode2 || undefined,
      ctaUrl: (campaign as any).ctaUrl || undefined,
      ctaText: (campaign as any).ctaText || undefined,
    });

    // Set template metadata for hero image fallback (from ZIP import)
    if (template?.metadata) {
      try {
        const metadata = typeof template.metadata === 'string'
          ? JSON.parse(template.metadata)
          : template.metadata as { main_image_url?: string; brand_hero_images?: Record<string, string> };
        engine.setTemplateMetadata(metadata);
      } catch (e) {
        console.error("[email-sender] Error parsing template metadata:", e);
      }
    }

    // Render the template with all variables injected
    const subjectTemplate = campaign.subject || template?.subject || "No Subject";
    const htmlTemplate = template?.html || "";
    const textTemplate = template?.plainText || "";

    const rendered = engine.renderEmail(subjectTemplate, htmlTemplate, textTemplate);

    return {
      to: contact.email,
      from: campaign.fromEmail || `noreply@${domain.domain}`,
      fromName: campaign.fromName || undefined,
      replyTo: campaign.replyTo || undefined,
      subject: rendered.subject,
      html: rendered.html || undefined,
      text: rendered.text || undefined,
      headers: {
        "List-Unsubscribe": `<${unsubscribeUrl}>, <mailto:unsubscribe@${domain.domain}?subject=unsubscribe>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        "Feedback-ID": `${campaign.id}:${campaign.brandId || 'default'}:${domain.domain}:mailforge`,
        "Precedence": "bulk",
        "X-Auto-Response-Suppress": "OOF, AutoReply",
        "X-Campaign-ID": campaign.id.toString(),
        "X-Contact-ID": contact.id.toString(),
      },
      tags: [campaign.name, `campaign-${campaign.id}`],
      metadata: {
        campaignId: campaign.id,
        contactId: contact.id,
        domainId: domain.id,
      },
    };
  }

  private async handleSendResult(
    queueItemId: number,
    result: SendResult,
    contact: Contact,
    campaign: Campaign,
    node: Node,
    domain: SendingDomain
  ): Promise<void> {
    if (result.success) {
      const now = new Date();
      // B-DISPATCH-1 (2026-05-22): atomic settle via DispatchFinalizer.
      // Replaces the prior 2-write sequence (storage.updateQueueItem then
      // a separate dbPool.query for campaigns.delivered_count) that could
      // permanently desync campaigns.delivered_count if a crash landed
      // between the two writes. The finalizer's single CTE updates
      // send_queue + campaigns atomically and is idempotent via
      // `WHERE delivered_at IS NULL`, so retries / webhook races never
      // double-bump. Also COALESCE-stamps sendingDomainId (Bug A fix,
      // T-B1.5 — was previously a separate updateQueueItem).
      const settlement = await finalizeDelivered({
        queueItemId,
        deliveredAt: now,
        providerMessageId: result.messageId ?? null,
        sendingDomainId: domain.id,
      });

      // Only write events + bump counters on a FRESH settlement
      // (rowsAffected === 1). A duplicate call (rowsAffected === 0)
      // means the row was already delivered — events and counters were
      // written on the original settlement and re-writing them would
      // double-count node.sent_today / domain.sent_today.
      if (settlement.rowsAffected > 0) {
        // Audit W3: order the post-settlement side effects so the SAFETY-CRITICAL
        // writes (node/domain sent_today counters that gate warmup caps) happen
        // FIRST and can never be skipped by an observability-event write failure.
        // Pre-fix the events were written first, so a createEvent throw left the
        // row settled but the counters un-incremented → sent_today UNDER-counts →
        // routing believes it has more headroom and can BREACH the warmup cap (the
        // dangerous direction for deliverability). Counters first, events
        // best-effort, all still gated by the idempotent rowsAffected>0 check so a
        // duplicate settlement never double-bumps.
        await storage.incrementNodeSentCounters(node.id);
        await storage.incrementDomainSentCounter(domain.id);

        // Observability events are best-effort: a failure here must NOT throw out
        // of the settled path nor undo the counter writes above.
        try {
          await storage.createEvent({
            eventType: "sent",
            provider: result.provider,
            nodeId: node.id,
            sendingDomainId: domain.id,
            contactId: contact.id,
            campaignId: campaign.id,
            sendQueueId: queueItemId,
            timestamp: result.timestamp,
            meta: { messageId: result.messageId },
          });
          await storage.createEvent({
            eventType: "delivered",
            provider: result.provider,
            nodeId: node.id,
            sendingDomainId: domain.id,
            contactId: contact.id,
            campaignId: campaign.id,
            sendQueueId: queueItemId,
            timestamp: result.timestamp,
          });
        } catch (evErr) {
          console.warn(`[email-sender] Failed to record sent/delivered event for item ${queueItemId}: ${evErr instanceof Error ? evErr.message : String(evErr)}`);
        }
      }
    } else {
      const queueItem = await storage.getQueueItem(queueItemId);
      const attempts = (queueItem?.attempts || 0) + 1;

      if (attempts >= 3) {
        await storage.updateQueueItem(queueItemId, {
          status: "failed",
          error: result.error,
        });

        if (result.error?.includes("bounce") || result.error?.includes("invalid")) {
          // B-AUDIT-2026-05-22: atomic. Pre-fix, a crash between
          // createSuppression and updateContact left the contact "active"
          // while globally suppressed — confirmed in audit.
          await storage.suppressContact({
            contactId: contact.id,
            email: contact.email,
            reason: "bounce",
            source: campaign.name,
            contactStatus: "bounced",
          });
        }
      } else {
        await storage.updateQueueItem(queueItemId, {
          status: "queued",
          error: result.error,
          attempts,
        });
      }
    }
  }

  async selectBestRoute(contact: Contact, campaign: Campaign): Promise<RoutingDecision | null> {
    const [nodes, allDomains, pools, rules] = await Promise.all([
      storage.getNodes(),
      storage.getDomains(),
      storage.getIpPools(),
      storage.getRoutingRules(),
    ]);

    const campaignDomainIds = campaign.domainIds as number[] | undefined;
    const domains = (campaignDomainIds && campaignDomainIds.length > 0)
      ? allDomains.filter(d => campaignDomainIds.includes(d.id))
      : allDomains;

    const decision = await routingEngine.route({
      contact,
      campaign,
      nodes,
      domains,
      pools,
      rules,
    });

    return decision;
  }

  markNodeFailure(nodeId: number, retryAfterMinutes: number = 5): void {
    routingEngine.markNodeFailure(nodeId, retryAfterMinutes);
  }

  clearNodeFailure(nodeId: number): void {
    routingEngine.clearNodeFailure(nodeId);
  }

  async processQueue(limit: number = 100): Promise<{ processed: number; sent: number; failed: number }> {
    const queueItems = await storage.getQueue("queued");
    const itemsToProcess = queueItems.slice(0, limit);

    let processed = 0;
    let sent = 0;
    let failed = 0;

    for (const item of itemsToProcess) {
      processed++;

      if (!item.contactId || !item.campaignId) {
        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: "Missing contact or campaign ID",
        });
        failed++;
        continue;
      }

      const contact = await storage.getContact(item.contactId);
      const campaign = await storage.getCampaign(item.campaignId);

      if (!contact || !campaign) {
        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: "Contact or campaign not found",
        });
        failed++;
        continue;
      }

      if (!isContactEligibleForCampaign(contact, campaign)) {
        await storage.updateQueueItem(item.id, {
          status: "cancelled",
          error: `Contact not eligible (status=${contact.status}, marketingStatus=${contact.marketingStatus})`,
        });
        failed++;
        continue;
      }

      // Wave D defense-in-depth — admin /api/queue/process endpoint bypasses
      // claimQueueItems(), so the storage-level claim gate doesn't protect
      // this loop. Architect review (2026-05-04) flagged this path. We leave
      // the row in 'queued' state (don't mark cancelled) so it auto-resumes
      // when the campaign is unpaused — matches storage.claimQueueItems()
      // behavior. Status list MUST stay in lock-step with the shared util.
      const { NON_SENDABLE_CAMPAIGN_STATES } = await import("../utils/campaign-status");
      if (NON_SENDABLE_CAMPAIGN_STATES.has(campaign.status as string)) {
        log(`processQueue: skipping queue item ${item.id} — campaign ${campaign.id} status='${campaign.status}' (left in queued for resume)`, "email-sender");
        continue;
      }

      let node: Node | undefined;
      let domain: SendingDomain | undefined;

      if (item.nodeId && item.sendingDomainId) {
        node = await storage.getNode(item.nodeId);
        domain = await storage.getDomain(item.sendingDomainId);
      }

      if (!node || !domain) {
        const route = await this.selectBestRoute(contact, campaign);
        if (!route) {
          await storage.updateQueueItem(item.id, {
            status: "failed",
            error: "No available sending route",
          });
          failed++;
          continue;
        }
        node = route.node;
        domain = route.domain;
      }

      let template: Template | null = null;
      if (campaign.templateId) {
        template = await storage.getTemplate(campaign.templateId) || null;
      }

      const result = await this.sendEmail({
        queueItemId: item.id,
        contact,
        campaign,
        template,
        node,
        domain,
      });

      if (result.success) {
        sent++;
      } else {
        failed++;
      }

      await new Promise(resolve => setTimeout(resolve, 50));
    }

    return { processed, sent, failed };
  }
}

export const emailSender = new EmailSender();
