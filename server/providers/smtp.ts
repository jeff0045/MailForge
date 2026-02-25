import type { EmailMessage, EmailProvider, ProviderConfig, SendResult } from "./types";
import type { Node } from "@shared/schema";
import * as net from "net";
import * as tls from "tls";
import * as crypto from "crypto";
import { withRetry, RETRYABLE_SMTP_ERRORS } from "../utils/retry";

function relaxedCanonicializeHeader(name: string, value: string): string {
  const lcName = name.toLowerCase();
  const normalizedValue = value.replace(/\r?\n[ \t]+/g, " ").replace(/[ \t]+/g, " ").trim();
  return `${lcName}:${normalizedValue}`;
}

function relaxedCanonicalizeBody(body: string): string {
  let canonicalized = body.replace(/\r?\n/g, "\r\n");
  canonicalized = canonicalized.replace(/[ \t]+\r\n/g, "\r\n");
  canonicalized = canonicalized.replace(/[ \t]+/g, " ");
  canonicalized = canonicalized.replace(/(\r\n)+$/, "\r\n");
  if (!canonicalized.endsWith("\r\n")) {
    canonicalized += "\r\n";
  }
  return canonicalized;
}

function normalizeCrlf(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

function signDkim(
  rawHeaders: Array<{ name: string; value: string }>,
  body: string,
  domain: string,
  selector: string,
  privateKey: string
): string {
  const signedHeaderNames = rawHeaders.map(h => h.name.toLowerCase());

  const canonBody = relaxedCanonicalizeBody(body);
  const bodyHash = crypto.createHash("sha256").update(canonBody).digest("base64");

  const timestamp = Math.floor(Date.now() / 1000);

  const dkimFields = [
    `v=1`,
    `a=rsa-sha256`,
    `c=relaxed/relaxed`,
    `d=${domain}`,
    `s=${selector}`,
    `t=${timestamp}`,
    `bh=${bodyHash}`,
    `h=${signedHeaderNames.join(":")}`,
    `b=`,
  ];

  const dkimHeaderValue = dkimFields.join("; ");

  let headerData = "";
  for (const h of rawHeaders) {
    headerData += relaxedCanonicializeHeader(h.name, h.value) + "\r\n";
  }
  headerData += relaxedCanonicializeHeader("DKIM-Signature", dkimHeaderValue);

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(headerData);
  const signature = signer.sign(privateKey, "base64");

  const wrappedSig = signature.replace(/(.{76})/g, "$1\r\n        ");

  return `DKIM-Signature: ${dkimFields.slice(0, -1).join("; ")};\r\n        b=${wrappedSig}`;
}

const GLOBAL_SEND_TIMEOUT_MS = 60000;

export class SmtpProvider implements EmailProvider {
  name = "smtp";

  async send(message: EmailMessage, config: ProviderConfig): Promise<SendResult> {
    const { node } = config;
    
    if (!node.host || !node.port) {
      return {
        success: false,
        error: "SMTP host and port are required",
        provider: this.name,
        timestamp: new Date(),
      };
    }

    try {
      const messageId = await withRetry(
        () => this.sendSmtpEmail(message, node),
        {
          maxAttempts: 3,
          initialDelayMs: 1000,
          maxDelayMs: 15000,
          retryableErrors: RETRYABLE_SMTP_ERRORS,
          onRetry: (attempt, error, delay) => {
            console.log(`[SMTP] Send attempt ${attempt} failed: ${error.message}. Retrying in ${Math.round(delay)}ms...`);
          },
        }
      );
      return {
        success: true,
        messageId,
        provider: this.name,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown SMTP error",
        provider: this.name,
        timestamp: new Date(),
      };
    }
  }

  private getPassword(node: Node): string | null {
    if (!node.password) return null;
    if (node.password.startsWith('ENV:')) {
      const envVar = node.password.substring(4);
      return process.env[envVar] || null;
    }
    return node.password;
  }

  private getDkimSigningDomain(fromEmail: string): string {
    const match = fromEmail.match(/@([^>]+)/);
    return match ? match[1] : "";
  }

  private getEhloHostname(node: Node): string {
    const PORT_TO_HOSTNAME: Record<number, string> = {
      10013: "mail2.play-777-now.com",
      10204: "mail3.play-777-now.com",
      10205: "mail4.play-777-now.com",
      10207: "mail5.play-777-now.com",
      10210: "mail6.play-777-now.com",
      10182: "mail7.play-777-now.com",
      10183: "mail8.play-777-now.com",
      10184: "mail9.play-777-now.com",
      10018: "mail10.play-777-now.com",
    };
    if (node.port && PORT_TO_HOSTNAME[node.port]) {
      return PORT_TO_HOSTNAME[node.port];
    }
    if (node.host && node.host !== "127.0.0.1" && node.host !== "localhost") {
      return node.host;
    }
    return "mail2.play-777-now.com";
  }

  private async sendSmtpEmail(message: EmailMessage, node: Node): Promise<string> {
    return new Promise((resolve, reject) => {
      const ehloHost = this.getEhloHostname(node);
      const messageId = `<${Date.now()}.${Math.random().toString(36).substring(7)}@${ehloHost}>`;
      const password = this.getPassword(node);
      
      const connectHost = node.host || "127.0.0.1";
      const connectPort = node.port || 587;
      const isLocalhost = connectHost === "127.0.0.1" || connectHost === "localhost";
      
      let socket: net.Socket | tls.TLSSocket = connectPort === 465 
        ? tls.connect(connectPort, connectHost, { rejectUnauthorized: false })
        : net.connect(connectPort, connectHost);

      let buffer = "";
      let step = 0;
      let useStartTls = connectPort === 587;
      let startTlsSent = false;
      let tlsUpgraded = false;
      let resolved = false;

      const globalTimeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          socket.destroy();
          reject(new Error(`SMTP global timeout after ${GLOBAL_SEND_TIMEOUT_MS}ms to ${connectHost}:${connectPort}`));
        }
      }, GLOBAL_SEND_TIMEOUT_MS);

      const cleanup = () => {
        clearTimeout(globalTimeout);
      };

      const safeResolve = (value: string) => {
        if (!resolved) {
          resolved = true;
          cleanup();
          resolve(value);
        }
      };

      const safeReject = (error: Error) => {
        if (!resolved) {
          resolved = true;
          cleanup();
          socket.destroy();
          reject(error);
        }
      };

      console.log(`[SMTP DEBUG] Connecting to ${connectHost}:${connectPort} (EHLO ${ehloHost}), useStartTls=${useStartTls}`);

      const sendCommand = (cmd: string) => {
        console.log(`[SMTP DEBUG] >>> ${cmd.startsWith('AUTH') ? 'AUTH [hidden]' : cmd}`);
        socket.write(cmd + "\r\n");
      };

      const buildEmailData = (): string => {
        const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36)}`;
        
        const headers: Array<{ name: string; value: string }> = [];
        headers.push({ name: "From", value: message.fromName ? `"${message.fromName}" <${message.from}>` : message.from });
        headers.push({ name: "To", value: message.to });
        headers.push({ name: "Subject", value: message.subject });
        headers.push({ name: "Message-ID", value: messageId });
        headers.push({ name: "Date", value: new Date().toUTCString() });
        headers.push({ name: "MIME-Version", value: "1.0" });
        
        if (message.replyTo) {
          headers.push({ name: "Reply-To", value: message.replyTo });
        }
        
        if (message.headers) {
          for (const [key, value] of Object.entries(message.headers)) {
            headers.push({ name: key, value });
          }
        }

        let body = "";
        if (message.html && message.text) {
          headers.push({ name: "Content-Type", value: `multipart/alternative; boundary="${boundary}"` });
          body += `--${boundary}\r\n`;
          body += `Content-Type: text/plain; charset=utf-8\r\n\r\n`;
          body += `${normalizeCrlf(message.text)}\r\n`;
          body += `--${boundary}\r\n`;
          body += `Content-Type: text/html; charset=utf-8\r\n\r\n`;
          body += `${normalizeCrlf(message.html)}\r\n`;
          body += `--${boundary}--\r\n`;
        } else if (message.html) {
          headers.push({ name: "Content-Type", value: "text/html; charset=utf-8" });
          body += `${normalizeCrlf(message.html)}\r\n`;
        } else {
          headers.push({ name: "Content-Type", value: "text/plain; charset=utf-8" });
          body += `${normalizeCrlf(message.text || "")}\r\n`;
        }

        let headerBlock = "";
        for (const h of headers) {
          headerBlock += `${h.name}: ${h.value}\r\n`;
        }

        const signingDomain = this.getDkimSigningDomain(message.from);
        if (node.dkimPrivateKey && node.dkimSelector && signingDomain) {
          try {
            const dkimSignature = signDkim(headers, body, signingDomain, node.dkimSelector, node.dkimPrivateKey);
            console.log(`[DKIM] Signed with selector=${node.dkimSelector}, domain=${signingDomain}`);
            return dkimSignature + "\r\n" + headerBlock + "\r\n" + body + "\r\n.\r\n";
          } catch (err) {
            console.error(`[DKIM] Signing failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        return headerBlock + "\r\n" + body + "\r\n.\r\n";
      };

      const commands: string[] = [];
      commands.push(`EHLO ${ehloHost}`);
      if (node.username && password) {
        const auth = Buffer.from(`\x00${node.username}\x00${password}`).toString("base64");
        commands.push(`AUTH PLAIN ${auth}`);
      }
      commands.push(`MAIL FROM:<${message.from}>`);
      commands.push(`RCPT TO:<${message.to}>`);
      commands.push("DATA");

      const handleData = (data: Buffer) => {
        if (resolved) return;
        const chunk = data.toString();
        console.log(`[SMTP DEBUG] <<< ${chunk.replace(/\r?\n/g, ' | ')}`);
        buffer += chunk;
        const lines = buffer.split("\r\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line || resolved) continue;
          const code = parseInt(line.substring(0, 3));
          console.log(`[SMTP DEBUG] Processing line: code=${code}, startTlsSent=${startTlsSent}, tlsUpgraded=${tlsUpgraded}, step=${step}`);

          if (code >= 400) {
            safeReject(new Error(`SMTP error: ${line}`));
            return;
          }

          if (useStartTls && !tlsUpgraded) {
            if (!startTlsSent) {
              sendCommand(`EHLO ${ehloHost}`);
              startTlsSent = true;
            } else if (code === 250 && !line.includes("-")) {
              sendCommand("STARTTLS");
            } else if (code === 220 && startTlsSent) {
              const oldSocket = socket as net.Socket;
              oldSocket.removeAllListeners("data");
              oldSocket.removeAllListeners("error");
              oldSocket.removeAllListeners("timeout");
              socket = tls.connect({
                socket: oldSocket,
                host: connectHost,
                rejectUnauthorized: false,
              }, () => {
                tlsUpgraded = true;
                step = 0;
                sendCommand(commands[step]);
                step++;
              });
              socket.on("data", handleData);
              socket.on("error", (err) => {
                safeReject(new Error(`SMTP TLS error: ${err.message}`));
              });
              socket.on("timeout", () => {
                safeReject(new Error("SMTP TLS connection timeout"));
              });
              socket.setTimeout(30000);
              return;
            }
            continue;
          }

          const isFinalLine = !line.match(/^\d{3}-/);
          if (!isFinalLine) {
            continue;
          }

          if (step < commands.length) {
            sendCommand(commands[step]);
            step++;
          } else if (step === commands.length) {
            socket.write(buildEmailData());
            step++;
          } else {
            sendCommand("QUIT");
            socket.end();
            safeResolve(messageId);
          }
        }
      };

      socket.on("data", handleData);

      socket.on("error", (err) => {
        safeReject(new Error(`SMTP connection error: ${err.message}`));
      });

      socket.on("timeout", () => {
        safeReject(new Error("SMTP connection timeout"));
      });

      socket.setTimeout(30000);
    });
  }

  async validateConfig(node: Node): Promise<{ valid: boolean; error?: string }> {
    if (!node.host) {
      return { valid: false, error: "SMTP host is required" };
    }
    if (!node.port) {
      return { valid: false, error: "SMTP port is required" };
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(node.port!, node.host!, () => {
          socket.end();
          resolve();
        });
        socket.on("error", reject);
        socket.setTimeout(5000);
      });
      return { valid: true };
    } catch (error) {
      return { 
        valid: false, 
        error: `Cannot connect to SMTP server: ${error instanceof Error ? error.message : "Unknown error"}` 
      };
    }
  }
}
