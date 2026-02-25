import { storage } from "../storage";
import { getProvider, type EmailMessage, type SendResult } from "../providers";
import type { Node, SendingDomain, Contact, Campaign, Template, SendQueue } from "@shared/schema";
import { getWarmupDailyLimit } from "@shared/schema";
import { routingEngine, type RoutingDecision } from "./routing-engine";
import { UniversalInjectionEngine, type TranslationsConfig } from "./localization";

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

    return result;
  }

  private async buildMessage(
    contact: Contact,
    campaign: Campaign,
    template: Template | null,
    domain: SendingDomain
  ): Promise<EmailMessage> {
    const appDomain = process.env.REPLIT_DEV_DOMAIN || domain.domain;
    
    // Build unsubscribe URL with brandId for per-brand unsubscribe support
    const brandIdForUnsubscribe = contact.brandId || campaign.brandId;
    const unsubscribeUrl = brandIdForUnsubscribe
      ? `https://${appDomain}/api/unsubscribe/${contact.id}/${brandIdForUnsubscribe}`
      : `https://${appDomain}/api/unsubscribe/${contact.id}`;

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
        
        // Merge template translations on top (template overrides brand per-language)
        if (template?.translations) {
          try {
            const templateTranslations = typeof template.translations === 'string'
              ? JSON.parse(template.translations)
              : template.translations as TranslationsConfig;
            effectiveTranslations = { ...effectiveTranslations, ...templateTranslations };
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
          } catch (e) {}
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
        // RFC 8058: One-click unsubscribe headers (MUST be DKIM-signed)
        "List-Unsubscribe": `<${unsubscribeUrl}>, <mailto:unsubscribe@${domain.domain}?subject=unsubscribe>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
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
      await storage.updateQueueItem(queueItemId, {
        status: "sent",
        providerMessageId: result.messageId,
      });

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

      await storage.updateNode(node.id, {
        sentToday: (node.sentToday || 0) + 1,
        sentThisHour: (node.sentThisHour || 0) + 1,
      });

      await storage.updateDomain(domain.id, {
        sentToday: (domain.sentToday || 0) + 1,
      });
    } else {
      const queueItem = await storage.getQueueItem(queueItemId);
      const attempts = (queueItem?.attempts || 0) + 1;

      if (attempts >= 3) {
        await storage.updateQueueItem(queueItemId, {
          status: "failed",
          error: result.error,
        });

        if (result.error?.includes("bounce") || result.error?.includes("invalid")) {
          await storage.createSuppression({
            email: contact.email,
            reason: "bounce",
            source: campaign.name,
          });

          await storage.updateContact(contact.id, { status: "bounced" });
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
    const [nodes, domains, pools, rules] = await Promise.all([
      storage.getNodes(),
      storage.getDomains(),
      storage.getIpPools(),
      storage.getRoutingRules(),
    ]);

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

      if (contact.status !== "active") {
        await storage.updateQueueItem(item.id, {
          status: "cancelled",
          error: `Contact status: ${contact.status}`,
        });
        failed++;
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
