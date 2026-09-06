import type { EmailMessage, EmailProvider, ProviderConfig, SendResult } from "./types";
import type { Node } from "@shared/schema";

export class SendGridProvider implements EmailProvider {
  name = "sendgrid";

  async send(message: EmailMessage, config: ProviderConfig): Promise<SendResult> {
    const { node } = config;

    if (!node.apiKey) {
      return {
        success: false,
        error: "SendGrid API key is required",
        provider: this.name,
        timestamp: new Date(),
      };
    }

    try {
      const payload: Record<string, unknown> = {
        personalizations: [
          {
            to: [{ email: message.to }],
            subject: message.subject,
          },
        ],
        from: message.fromName
          ? { email: message.from, name: message.fromName }
          : { email: message.from },
        content: [] as Array<{ type: string; value: string }>,
        // H-E1 fix (2026-05-22): MailForge owns open tracking via its own
        // pixel + webhook ingest. SendGrid's open_tracking strips our pixel
        // and substitutes a SendGrid one, causing under-fire and divergent
        // open-rate signal. Click-tracking left ON because we don't rewrite
        // links on the SendGrid path. Locked by
        // script/test-provider-open-tracking-disabled.ts.
        tracking_settings: {
          click_tracking: { enable: true },
          open_tracking: { enable: false },
        },
      };

      if (message.replyTo) {
        payload.reply_to = { email: message.replyTo };
      }

      const content = payload.content as Array<{ type: string; value: string }>;
      if (message.text) {
        content.push({ type: "text/plain", value: message.text });
      }
      if (message.html) {
        content.push({ type: "text/html", value: message.html });
      }

      if (message.headers) {
        payload.headers = message.headers;
      }

      if (message.tags && message.tags.length > 0) {
        payload.categories = message.tags;
      }

      if (message.metadata) {
        payload.custom_args = message.metadata;
      }

      const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${node.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMessage = errorData.errors?.[0]?.message || `SendGrid API error: ${response.status}`;
        throw new Error(errorMessage);
      }

      const messageId = response.headers.get("X-Message-Id") || undefined;

      return {
        success: true,
        messageId,
        provider: this.name,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown SendGrid error",
        provider: this.name,
        timestamp: new Date(),
      };
    }
  }

  async validateConfig(node: Node): Promise<{ valid: boolean; error?: string }> {
    if (!node.apiKey) {
      return { valid: false, error: "SendGrid API key is required" };
    }

    try {
      const response = await fetch("https://api.sendgrid.com/v3/user/profile", {
        headers: {
          "Authorization": `Bearer ${node.apiKey}`,
        },
      });

      if (!response.ok) {
        if (response.status === 401) {
          return { valid: false, error: "Invalid SendGrid API key" };
        }
        return { valid: false, error: `SendGrid API error: ${response.status}` };
      }

      return { valid: true };
    } catch (error) {
      return { 
        valid: false, 
        error: `Cannot connect to SendGrid: ${error instanceof Error ? error.message : "Unknown error"}` 
      };
    }
  }

  async getQuotaInfo(node: Node): Promise<{ remaining: number; resetAt: Date }> {
    if (!node.apiKey) {
      return {
        remaining: 0,
        resetAt: new Date(),
      };
    }

    try {
      const response = await fetch("https://api.sendgrid.com/v3/user/credits", {
        headers: {
          "Authorization": `Bearer ${node.apiKey}`,
        },
      });

      if (response.ok) {
        const data = await response.json();
        return {
          remaining: data.remaining || node.maxPerDay || 10000,
          resetAt: data.reset_at ? new Date(data.reset_at) : new Date(new Date().setHours(24, 0, 0, 0)),
        };
      }
    } catch {
    }

    return {
      remaining: node.maxPerDay ? node.maxPerDay - (node.sentToday || 0) : 10000,
      resetAt: new Date(new Date().setHours(24, 0, 0, 0)),
    };
  }
}
