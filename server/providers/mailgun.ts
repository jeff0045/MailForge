import type { EmailMessage, EmailProvider, ProviderConfig, SendResult } from "./types";
import type { Node } from "@shared/schema";

export class MailgunProvider implements EmailProvider {
  name = "mailgun";

  async send(message: EmailMessage, config: ProviderConfig): Promise<SendResult> {
    const { node, domain } = config;

    const isEuRegion = /^eu\./i.test(node.host || "");

    // Audit W5 (no token fallback when a key IS configured): a node that set its
    // own credential — a literal key OR an `ENV:VAR` reference — must NEVER
    // silently fall back to the global Mailgun account key. Pre-fix, an `ENV:`
    // ref to an unset/typo'd var (OR an empty/whitespace apiKey field) resolved to
    // null and then dropped through to the global MAILGUN_API_KEY, sending that
    // node's mail through the WRONG account and cross-contaminating brand/IP
    // reputation. "Configured" means the apiKey field is PRESENT (not null) — even
    // an empty/whitespace value counts as an operator-set field and hard-fails
    // rather than leaking to the global key. The global fallback is honoured ONLY
    // when the node has NO apiKey field at all (null/undefined).
    const hadExplicitKey = node.apiKey != null;
    let apiKey: string | null = node.apiKey?.trim() ? node.apiKey.trim() : null;
    if (apiKey?.startsWith("ENV:")) {
      const envVar = apiKey.substring(4);
      apiKey = process.env[envVar]?.trim() || null;
    }
    if (!apiKey && !hadExplicitKey) {
      apiKey = isEuRegion
        ? (process.env.MAILGUN_EU_API_KEY?.trim() || process.env.MAILGUN_API_KEY?.trim() || null)
        : (process.env.MAILGUN_API_KEY?.trim() || null);
    }
    if (!apiKey) {
      return {
        success: false,
        error: hadExplicitKey
          ? `Mailgun node apiKey is configured but empty or unresolved (check its value / ENV: reference) — refusing to fall back to the global account key`
          : `Mailgun API key is required (set in node or ${isEuRegion ? "MAILGUN_EU_API_KEY" : "MAILGUN_API_KEY"} env var)`,
        provider: this.name,
        timestamp: new Date(),
      };
    }

    const rawHost = node.host || domain?.domain;
    const mailgunDomain = rawHost?.replace(/^eu\./, "") || null;
    if (!mailgunDomain) {
      return {
        success: false,
        error: "Mailgun sending domain is required",
        provider: this.name,
        timestamp: new Date(),
      };
    }

    try {
      const formData = new FormData();
      formData.append("from", message.fromName 
        ? `${message.fromName} <${message.from}>` 
        : message.from);
      formData.append("to", message.to);
      formData.append("subject", message.subject);
      
      if (message.html) {
        formData.append("html", message.html);
      }
      if (message.text) {
        formData.append("text", message.text);
      }
      if (message.replyTo) {
        formData.append("h:Reply-To", message.replyTo);
      }

      if (message.headers) {
        for (const [key, value] of Object.entries(message.headers)) {
          formData.append(`h:${key}`, value);
        }
      }

      if (message.tags) {
        for (const tag of message.tags) {
          formData.append("o:tag", tag);
        }
      }

      // H-E1 fix (2026-05-22): MailForge owns open tracking via its own pixel
      // + webhook ingest. Letting Mailgun also enable open-tracking causes it
      // to substitute its own pixel for ours, which under-fires and causes
      // MG open-rate to look ~half of SES on similar volume (see replit.md
      // "Mailgun double open-tracking gotcha"). Pixel/webhook own opens;
      // Mailgun click-tracking still ON because we don't rewrite links on
      // the provider path. Locked by script/test-provider-open-tracking-disabled.ts.
      formData.append("o:tracking", "yes");
      formData.append("o:tracking-clicks", "yes");
      formData.append("o:tracking-opens", "no");

      const baseUrl = isEuRegion 
        ? "https://api.eu.mailgun.net/v3" 
        : "https://api.mailgun.net/v3";

      const response = await fetch(`${baseUrl}/${mailgunDomain}/messages`, {
        method: "POST",
        headers: {
          "Authorization": `Basic ${Buffer.from(`api:${apiKey}`).toString("base64")}`,
        },
        body: formData,
      });

      if (!response.ok) {
        const text = await response.text();
        let errorMessage: string;
        try {
          const data = JSON.parse(text);
          errorMessage = data.message || `Mailgun API error: ${response.status}`;
        } catch {
          errorMessage = `Mailgun ${response.status}: ${response.statusText}. Check API key and domain (${mailgunDomain}) are valid.`;
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();

      return {
        success: true,
        messageId: data.id,
        provider: this.name,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown Mailgun error",
        provider: this.name,
        timestamp: new Date(),
      };
    }
  }

  async validateConfig(node: Node): Promise<{ valid: boolean; error?: string }> {
    if (!node.apiKey) {
      return { valid: false, error: "Mailgun API key is required" };
    }

    try {
      const isEuRegion = /^eu\./i.test(node.host || "");
      const baseUrl = isEuRegion 
        ? "https://api.eu.mailgun.net/v3" 
        : "https://api.mailgun.net/v3";

      const response = await fetch(`${baseUrl}/domains`, {
        headers: {
          "Authorization": `Basic ${Buffer.from(`api:${node.apiKey}`).toString("base64")}`,
        },
      });

      if (!response.ok) {
        const data = await response.json();
        return { valid: false, error: data.message || "Invalid Mailgun credentials" };
      }

      return { valid: true };
    } catch (error) {
      return { 
        valid: false, 
        error: `Cannot connect to Mailgun: ${error instanceof Error ? error.message : "Unknown error"}` 
      };
    }
  }

  async getQuotaInfo(node: Node): Promise<{ remaining: number; resetAt: Date }> {
    return {
      remaining: node.maxPerDay ? node.maxPerDay - (node.sentToday || 0) : 10000,
      resetAt: new Date(new Date().setHours(24, 0, 0, 0)),
    };
  }
}
