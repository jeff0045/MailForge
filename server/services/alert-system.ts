import { storage } from "../storage";

export type AlertType = 
  | "rdns_failure" 
  | "tls_failure" 
  | "blacklist_detected" 
  | "spam_threshold_exceeded" 
  | "bounce_threshold_exceeded"
  | "warmup_paused"
  | "dmarc_alignment_low"
  | "domain_reputation_drop"
  | "daily_audit_critical"
  | "delivery_test_spam"
  | "delivery_test_failed"
  | "campaign_rollover_failed";

export type AlertSeverity = "info" | "warning" | "critical";

export interface Alert {
  type: AlertType;
  severity: AlertSeverity;
  title: string;
  message: string;
  resourceType: "node" | "domain" | "campaign" | "system";
  resourceId?: number;
  metadata?: Record<string, unknown>;
  timestamp: Date;
}

export interface WebhookConfig {
  url: string;
  secret?: string;
  enabledAlerts: AlertType[];
}

export class AlertSystem {
  private webhooks: WebhookConfig[] = [];
  private alertHistory: Alert[] = [];
  private maxHistorySize = 1000;
  private lastAlertByType: Map<string, Date> = new Map();
  private deduplicationWindow = 60 * 60 * 1000; // 1 hour

  constructor() {
    this.loadWebhooksFromEnv();
  }

  /**
   * Check if alert should be deduplicated (prevent alert fatigue)
   */
  private shouldDeduplicate(alert: Alert): boolean {
    const key = `${alert.type}-${alert.resourceType}-${alert.resourceId || "system"}`;
    const lastSent = this.lastAlertByType.get(key);
    
    if (lastSent && (Date.now() - lastSent.getTime()) < this.deduplicationWindow) {
      console.log(`[AlertSystem] Deduplicating ${alert.type} alert (sent ${Math.round((Date.now() - lastSent.getTime()) / 60000)}m ago)`);
      return true;
    }
    
    this.lastAlertByType.set(key, new Date());
    return false;
  }

  /**
   * Detect if webhook is Slack or Discord and format accordingly
   */
  private detectWebhookType(url: string): "slack" | "discord" | "generic" {
    if (url.includes("hooks.slack.com")) return "slack";
    if (url.includes("discord.com/api/webhooks")) return "discord";
    return "generic";
  }

  /**
   * Format payload for Slack
   */
  private formatSlackPayload(alert: Alert): Record<string, unknown> {
    const emoji = alert.severity === "critical" ? ":rotating_light:" : 
                  alert.severity === "warning" ? ":warning:" : ":information_source:";
    
    return {
      text: `${emoji} *${alert.title}*`,
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: `${emoji} ${alert.title}`, emoji: true }
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Severity:*\n${alert.severity.toUpperCase()}` },
            { type: "mrkdwn", text: `*Time:*\n${alert.timestamp.toISOString()}` },
          ]
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: `*Details:*\n${alert.message}` }
        },
        {
          type: "context",
          elements: [
            { type: "mrkdwn", text: `Resource: ${alert.resourceType}${alert.resourceId ? ` #${alert.resourceId}` : ""}` }
          ]
        }
      ]
    };
  }

  /**
   * Format payload for Discord
   */
  private formatDiscordPayload(alert: Alert): Record<string, unknown> {
    const color = alert.severity === "critical" ? 0xFF0000 : 
                  alert.severity === "warning" ? 0xFFA500 : 0x0099FF;
    
    return {
      embeds: [{
        title: alert.title,
        description: alert.message,
        color,
        fields: [
          { name: "Severity", value: alert.severity.toUpperCase(), inline: true },
          { name: "Resource", value: `${alert.resourceType}${alert.resourceId ? ` #${alert.resourceId}` : ""}`, inline: true },
        ],
        timestamp: alert.timestamp.toISOString(),
        footer: { text: "MailForge Alert System" }
      }]
    };
  }

  private loadWebhooksFromEnv(): void {
    const webhookUrl = process.env.ALERT_WEBHOOK_URL;
    const webhookSecret = process.env.ALERT_WEBHOOK_SECRET;

    if (webhookUrl) {
      this.webhooks.push({
        url: webhookUrl,
        secret: webhookSecret,
        enabledAlerts: [
          "rdns_failure",
          "tls_failure", 
          "blacklist_detected",
          "spam_threshold_exceeded",
          "bounce_threshold_exceeded",
          "warmup_paused",
          "dmarc_alignment_low",
          "domain_reputation_drop",
          "daily_audit_critical",
          "delivery_test_spam",
          "delivery_test_failed",
          // Audit W6: a skipped recurring-campaign occurrence is a silent
          // delivery gap — operators must be paged for it by default.
          "campaign_rollover_failed",
        ],
      });
      console.log("[AlertSystem] Webhook configured:", webhookUrl);
    }
  }

  addWebhook(config: WebhookConfig): void {
    this.webhooks.push(config);
  }

  removeWebhook(url: string): void {
    this.webhooks = this.webhooks.filter(w => w.url !== url);
  }

  async sendAlert(alert: Alert, bypassDeduplication: boolean = false): Promise<void> {
    // Always add to history
    this.alertHistory.unshift(alert);
    if (this.alertHistory.length > this.maxHistorySize) {
      this.alertHistory = this.alertHistory.slice(0, this.maxHistorySize);
    }

    console.log(`[Alert] ${alert.severity.toUpperCase()}: ${alert.title} - ${alert.message}`);

    // Always log to database
    await storage.createEvent({
      eventType: `alert_${alert.type}`,
      nodeId: alert.resourceType === "node" ? alert.resourceId : undefined,
      sendingDomainId: alert.resourceType === "domain" ? alert.resourceId : undefined,
      timestamp: alert.timestamp,
      meta: {
        severity: alert.severity,
        title: alert.title,
        message: alert.message,
        metadata: alert.metadata,
      },
    });

    // Check deduplication for webhooks (prevent alert fatigue)
    if (!bypassDeduplication && this.shouldDeduplicate(alert)) {
      return;
    }

    // Send to webhooks
    for (const webhook of this.webhooks) {
      if (webhook.enabledAlerts.includes(alert.type)) {
        await this.sendWebhook(webhook, alert);
      }
    }
  }

  private async sendWebhook(webhook: WebhookConfig, alert: Alert): Promise<void> {
    try {
      const webhookType = this.detectWebhookType(webhook.url);
      let payload: Record<string, unknown>;

      // Format payload based on webhook type
      if (webhookType === "slack") {
        payload = this.formatSlackPayload(alert);
      } else if (webhookType === "discord") {
        payload = this.formatDiscordPayload(alert);
      } else {
        // Generic JSON payload
        payload = {
          type: alert.type,
          severity: alert.severity,
          title: alert.title,
          message: alert.message,
          resourceType: alert.resourceType,
          resourceId: alert.resourceId,
          metadata: alert.metadata,
          timestamp: alert.timestamp.toISOString(),
        };
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };

      // Add signature for generic webhooks
      if (webhook.secret && webhookType === "generic") {
        const crypto = await import("crypto");
        const signature = crypto
          .createHmac("sha256", webhook.secret)
          .update(JSON.stringify(payload))
          .digest("hex");
        headers["X-Signature"] = signature;
      }

      const response = await fetch(webhook.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        console.error(`[AlertSystem] Webhook failed: ${response.status}`);
      } else {
        console.log(`[AlertSystem] ${webhookType} webhook sent successfully`);
      }
    } catch (error) {
      console.error("[AlertSystem] Webhook error:", error);
    }
  }

  async alertRdnsFailure(nodeId: number, ip: string, expectedHostname: string): Promise<void> {
    await this.sendAlert({
      type: "rdns_failure",
      severity: "warning",
      title: "Reverse DNS Check Failed",
      message: `IP ${ip} does not have valid rDNS pointing to ${expectedHostname}`,
      resourceType: "node",
      resourceId: nodeId,
      metadata: { ip, expectedHostname },
      timestamp: new Date(),
    });
  }

  async alertTlsFailure(nodeId: number, host: string, error: string): Promise<void> {
    await this.sendAlert({
      type: "tls_failure",
      severity: "critical",
      title: "TLS Connection Failed",
      message: `SMTP server ${host} has TLS issues: ${error}`,
      resourceType: "node",
      resourceId: nodeId,
      metadata: { host, error },
      timestamp: new Date(),
    });
  }

  async alertBlacklistDetected(nodeId: number, ip: string, blacklists: string[]): Promise<void> {
    await this.sendAlert({
      type: "blacklist_detected",
      severity: "critical",
      title: "IP Blacklisted",
      message: `IP ${ip} is listed on ${blacklists.length} blacklist(s): ${blacklists.join(", ")}`,
      resourceType: "node",
      resourceId: nodeId,
      metadata: { ip, blacklists, count: blacklists.length },
      timestamp: new Date(),
    });
  }

  async alertSpamThresholdExceeded(domainId: number, domain: string, rate: number): Promise<void> {
    await this.sendAlert({
      type: "spam_threshold_exceeded",
      severity: "critical",
      title: "Spam Complaint Rate Exceeded",
      message: `Domain ${domain} has ${rate.toFixed(3)}% complaint rate (limit: 0.1%)`,
      resourceType: "domain",
      resourceId: domainId,
      metadata: { domain, rate, threshold: 0.1 },
      timestamp: new Date(),
    });
  }

  async alertBounceThresholdExceeded(domainId: number, domain: string, rate: number): Promise<void> {
    await this.sendAlert({
      type: "bounce_threshold_exceeded",
      severity: "warning",
      title: "Bounce Rate Exceeded",
      message: `Domain ${domain} has ${rate.toFixed(2)}% bounce rate (threshold: 5%)`,
      resourceType: "domain",
      resourceId: domainId,
      metadata: { domain, rate, threshold: 5 },
      timestamp: new Date(),
    });
  }

  async alertWarmupPaused(domainId: number, domain: string, reason: string): Promise<void> {
    await this.sendAlert({
      type: "warmup_paused",
      severity: "warning",
      title: "Domain Warmup Paused",
      message: `Warmup for ${domain} was paused: ${reason}`,
      resourceType: "domain",
      resourceId: domainId,
      metadata: { domain, reason },
      timestamp: new Date(),
    });
  }

  async alertDmarcAlignmentLow(domain: string, alignmentRate: number): Promise<void> {
    await this.sendAlert({
      type: "dmarc_alignment_low",
      severity: "warning",
      title: "DMARC Alignment Below Threshold",
      message: `Domain ${domain} has ${alignmentRate.toFixed(1)}% DMARC alignment (recommended: >95%)`,
      resourceType: "system",
      metadata: { domain, alignmentRate, threshold: 95 },
      timestamp: new Date(),
    });
  }

  async alertDomainReputationDrop(domainId: number, domain: string, oldScore: number, newScore: number): Promise<void> {
    await this.sendAlert({
      type: "domain_reputation_drop",
      severity: "warning",
      title: "Domain Reputation Dropped",
      message: `${domain} reputation dropped from ${oldScore} to ${newScore}`,
      resourceType: "domain",
      resourceId: domainId,
      metadata: { domain, oldScore, newScore, drop: oldScore - newScore },
      timestamp: new Date(),
    });
  }

  // Audit W6: a recurring campaign whose scheduleNextOccurrence throws used to be
  // swallowed by a log-only catch — the campaign then fell through to the terminal
  // sent CAS, silently dropping a scheduled occurrence with no operator signal.
  // Surfacing it as an alert means a missed recurrence is noticed instead of
  // discovered days later by absence of sends.
  async alertCampaignRolloverFailed(campaignId: number, campaignName: string, error: string): Promise<void> {
    await this.sendAlert({
      type: "campaign_rollover_failed",
      severity: "critical",
      title: "Recurring Campaign Rollover Failed",
      message: `Campaign "${campaignName}" (#${campaignId}) failed to schedule its next occurrence: ${error}. It was finalized as 'sent' — the recurrence may have been skipped.`,
      resourceType: "campaign",
      resourceId: campaignId,
      metadata: { campaignId, campaignName, error },
      timestamp: new Date(),
    });
  }

  getRecentAlerts(limit: number = 50): Alert[] {
    return this.alertHistory.slice(0, limit);
  }

  getAlertsByType(type: AlertType): Alert[] {
    return this.alertHistory.filter(a => a.type === type);
  }

  getAlertsBySeverity(severity: AlertSeverity): Alert[] {
    return this.alertHistory.filter(a => a.severity === severity);
  }

  getCriticalAlerts(): Alert[] {
    return this.getAlertsBySeverity("critical");
  }

  getWebhookStatus(): { url: string; enabledAlerts: AlertType[] }[] {
    return this.webhooks.map(w => ({
      url: w.url,
      enabledAlerts: w.enabledAlerts,
    }));
  }
}

export const alertSystem = new AlertSystem();
