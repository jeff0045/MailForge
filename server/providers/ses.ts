import type { EmailMessage, EmailProvider, ProviderConfig, SendResult } from "./types";
import type { Node } from "@shared/schema";
import * as crypto from "crypto";

export class SesProvider implements EmailProvider {
  name = "ses";

  async send(message: EmailMessage, config: ProviderConfig): Promise<SendResult> {
    const { node } = config;

    if (!node.apiKey || !node.host) {
      return {
        success: false,
        error: "AWS SES requires API key (access_key:secret_key format) and region (host field)",
        provider: this.name,
        timestamp: new Date(),
      };
    }

    try {
      const [accessKey, secretKey] = node.apiKey.split(":");
      if (!accessKey || !secretKey) {
        throw new Error("API key must be in format: access_key:secret_key");
      }

      const region = node.host;
      const endpoint = `https://email.${region}.amazonaws.com`;
      
      const rawMessage = this.buildRawEmail(message);
      const base64Message = Buffer.from(rawMessage).toString("base64");

      const params = new URLSearchParams();
      params.append("Action", "SendRawEmail");
      params.append("RawMessage.Data", base64Message);
      params.append("Version", "2010-12-01");

      const headers = this.signRequest(
        "POST",
        endpoint,
        params.toString(),
        accessKey,
        secretKey,
        region
      );

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body: params.toString(),
      });

      const responseText = await response.text();

      if (!response.ok) {
        const errorMatch = responseText.match(/<Message>([^<]+)<\/Message>/);
        let errorMsg = errorMatch ? errorMatch[1] : `SES API error: ${response.status}`;
        // Decode HTML entities
        errorMsg = errorMsg
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"');
        throw new Error(errorMsg);
      }

      const messageIdMatch = responseText.match(/<MessageId>([^<]+)<\/MessageId>/);
      const messageId = messageIdMatch ? messageIdMatch[1] : undefined;

      return {
        success: true,
        messageId,
        provider: this.name,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown SES error",
        provider: this.name,
        timestamp: new Date(),
      };
    }
  }

  private buildRawEmail(message: EmailMessage): string {
    const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36)}`;
    const messageId = `<${Date.now()}.${Math.random().toString(36).substring(7)}@ses.amazonaws.com>`;
    
    let email = "";
    email += `From: ${message.fromName ? `"${message.fromName}" <${message.from}>` : message.from}\r\n`;
    email += `To: ${message.to}\r\n`;
    email += `Subject: ${message.subject}\r\n`;
    email += `Message-ID: ${messageId}\r\n`;
    email += `Date: ${new Date().toUTCString()}\r\n`;
    email += `MIME-Version: 1.0\r\n`;
    
    if (message.replyTo) {
      email += `Reply-To: ${message.replyTo}\r\n`;
    }
    
    if (message.headers) {
      for (const [key, value] of Object.entries(message.headers)) {
        email += `${key}: ${value}\r\n`;
      }
    }

    if (message.html && message.text) {
      email += `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n`;
      email += `--${boundary}\r\n`;
      email += `Content-Type: text/plain; charset=utf-8\r\n\r\n`;
      email += `${message.text}\r\n`;
      email += `--${boundary}\r\n`;
      email += `Content-Type: text/html; charset=utf-8\r\n\r\n`;
      email += `${message.html}\r\n`;
      email += `--${boundary}--\r\n`;
    } else if (message.html) {
      email += `Content-Type: text/html; charset=utf-8\r\n\r\n`;
      email += `${message.html}\r\n`;
    } else {
      email += `Content-Type: text/plain; charset=utf-8\r\n\r\n`;
      email += `${message.text || ""}\r\n`;
    }

    return email;
  }

  private signRequest(
    method: string,
    endpoint: string,
    body: string,
    accessKey: string,
    secretKey: string,
    region: string
  ): Record<string, string> {
    const url = new URL(endpoint);
    const host = url.host;
    const service = "ses";
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "").split("T").join("T");
    const dateStamp = amzDate.substring(0, 8);

    const canonicalUri = "/";
    const canonicalQuerystring = "";
    const payloadHash = crypto.createHash("sha256").update(body).digest("hex");

    const canonicalHeaders = 
      `content-type:application/x-www-form-urlencoded\n` +
      `host:${host}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = "content-type;host;x-amz-date";

    const canonicalRequest = 
      `${method}\n${canonicalUri}\n${canonicalQuerystring}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

    const algorithm = "AWS4-HMAC-SHA256";
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = 
      `${algorithm}\n${amzDate}\n${credentialScope}\n${crypto.createHash("sha256").update(canonicalRequest).digest("hex")}`;

    const kDate = crypto.createHmac("sha256", `AWS4${secretKey}`).update(dateStamp).digest();
    const kRegion = crypto.createHmac("sha256", kDate).update(region).digest();
    const kService = crypto.createHmac("sha256", kRegion).update(service).digest();
    const kSigning = crypto.createHmac("sha256", kService).update("aws4_request").digest();
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    const authorizationHeader = 
      `${algorithm} Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return {
      "X-Amz-Date": amzDate,
      "Authorization": authorizationHeader,
    };
  }

  async validateConfig(node: Node): Promise<{ valid: boolean; error?: string }> {
    if (!node.apiKey) {
      return { valid: false, error: "AWS credentials required (format: access_key:secret_key)" };
    }
    if (!node.host) {
      return { valid: false, error: "AWS region required in host field (e.g., us-east-1)" };
    }

    const [accessKey, secretKey] = node.apiKey.split(":");
    if (!accessKey || !secretKey) {
      return { valid: false, error: "API key must be in format: access_key:secret_key" };
    }

    return { valid: true };
  }

  async getQuotaInfo(node: Node): Promise<{ remaining: number; resetAt: Date }> {
    return {
      remaining: node.maxPerDay ? node.maxPerDay - (node.sentToday || 0) : 1000,
      resetAt: new Date(new Date().setHours(24, 0, 0, 0)),
    };
  }
}
