import type { EmailMessage, EmailProvider, ProviderConfig, SendResult } from "./types";
import type { Node } from "@shared/schema";

export class MailgunProvider implements EmailProvider {
  name = "mailgun";

  async send(message: EmailMessage, config: ProviderConfig): Promise<SendResult> {
    const { node, domain } = config;

    // Get API key from node config or environment variable
    // Support ENV: prefix to read from environment variables
    let apiKey = node.apiKey;
    if (apiKey?.startsWith("ENV:")) {
      const envVar = apiKey.substring(4);
      apiKey = process.env[envVar] || null;
    }
    if (!apiKey) {
      apiKey = process.env.MAILGUN_API_KEY || null;
    }
    if (!apiKey) {
      return {
        success: false,
        error: "Mailgun API key is required (set in node or MAILGUN_API_KEY env var)",
        provider: this.name,
        timestamp: new Date(),
      };
    }

    // For Mailgun, use node.host which contains the Mailgun-verified domain
    const mailgunDomain = node.host || domain?.domain;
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

      formData.append("o:tracking", "no");
      formData.append("o:tracking-clicks", "no");
      formData.append("o:tracking-opens", "no");

      const region = node.host?.includes("eu") ? "eu" : "us";
      const baseUrl = region === "eu" 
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
      const region = node.host?.includes("eu") ? "eu" : "us";
      const baseUrl = region === "eu" 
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
