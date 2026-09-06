import type { EmailMessage, EmailProvider, ProviderConfig, SendResult } from "./types";
import type { Node } from "@shared/schema";
import * as net from "net";
import * as tls from "tls";
import * as crypto from "crypto";
import { withRetry, RETRYABLE_SMTP_ERRORS } from "../utils/retry";
import { SmtpConnectionPool } from "../services/smtp-connection-pool";

const smtpPool = new SmtpConnectionPool({ maxConnectionsPerNode: 15 });
smtpPool.initialize();

function stripHtmlToText(html: string): string {
  let text = html;
  text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/p>/gi, "\n\n");
  text = text.replace(/<\/div>/gi, "\n");
  text = text.replace(/<\/tr>/gi, "\n");
  text = text.replace(/<\/li>/gi, "\n");
  text = text.replace(/<li[^>]*>/gi, "- ");
  text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)");
  text = text.replace(/<img\s+[^>]*alt=["']([^"']+)["'][^>]*\/?>/gi, "[$1]");
  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/&nbsp;/gi, " ");
  text = text.replace(/&amp;/gi, "&");
  text = text.replace(/&lt;/gi, "<");
  text = text.replace(/&gt;/gi, ">");
  text = text.replace(/&quot;/gi, '"');
  text = text.replace(/&#39;/gi, "'");
  text = text.replace(/[ \t]+/g, " ");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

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

function encodeQuotedPrintable(text: string): string {
  const lines: string[] = [];
  const raw = Buffer.from(text, "utf-8");
  let line = "";
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i];
    if (byte === 0x0d && raw[i + 1] === 0x0a) {
      lines.push(line);
      line = "";
      i++;
      continue;
    }
    if (byte === 0x0a) {
      lines.push(line);
      line = "";
      continue;
    }
    let encoded: string;
    if (byte === 0x09 || byte === 0x20) {
      encoded = String.fromCharCode(byte);
    } else if (byte >= 0x21 && byte <= 0x7e && byte !== 0x3d) {
      encoded = String.fromCharCode(byte);
    } else {
      encoded = "=" + byte.toString(16).toUpperCase().padStart(2, "0");
    }
    if (line.length + encoded.length > 75) {
      lines.push(line + "=");
      line = encoded;
    } else {
      line += encoded;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.join("\r\n");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\x00]/g, "");
}

/**
 * T-OVH-50: pure, testable assembly of the SMTP DATA block. Extracted from
 * the previous closure inside sendSmtpEmail so script/check-headers-ovh.ts
 * can verify header hygiene without opening a TCP socket.
 *
 * Behavior is byte-identical to the prior inline buildEmailData — same
 * boundary format, same header ordering, same DKIM signing, same Return-Path
 * derivation. The only difference is that all closure inputs (ehloHost,
 * sendingDomain, dkim creds, now) are now explicit args. Callers must use
 * getDkimSigningDomain() / getEhloHostname() to compute the values exactly
 * as before.
 */
export interface AssembleEmailDataOpts {
  ehloHost: string;
  sendingDomain: string;
  dkimSelector?: string | null;
  dkimPrivateKey?: string | null;
  // T-OVH-52: when both *Pending fields are populated alongside the active
  // pair, assembleEmailData adds a SECOND DKIM-Signature header signed by
  // the pending key. Order is active-first / pending-second; recipient
  // MTAs accept any one valid signature (RFC 6376 §6.1) so either selector
  // can satisfy DKIM until DNS propagation is verified and the operator
  // promotes the pending key. If only the active pair is set (the steady
  // state), behavior is byte-identical to pre-rotation.
  dkimSelectorPending?: string | null;
  dkimPrivateKeyPending?: string | null;
  now?: number;
}
export interface AssembledEmailData {
  dataBlock: string;
  headers: Array<{ name: string; value: string }>;
  body: string;
  messageId: string;
  parsed: Record<string, string>;
}
export function assembleEmailData(message: EmailMessage, opts: AssembleEmailDataOpts): AssembledEmailData {
  const { ehloHost, sendingDomain, dkimSelector, dkimPrivateKey, dkimSelectorPending, dkimPrivateKeyPending } = opts;
  const nowMs = opts.now ?? Date.now();
  const boundary = `----=_Part_${nowMs}_${Math.random().toString(36)}`;
  const alignedMessageId = `<${nowMs}.${Math.random().toString(36).substring(2, 10)}@${sendingDomain || ehloHost}>`;

  const safeFrom = sanitizeHeaderValue(message.from);
  const safeTo = sanitizeHeaderValue(message.to);
  const safeMessageId = sanitizeHeaderValue(alignedMessageId);
  const safeReturnPath = sanitizeHeaderValue(`<bounce@${sendingDomain || ehloHost}>`);

  const headers: Array<{ name: string; value: string }> = [];
  headers.push({ name: "From", value: message.fromName ? `"${sanitizeHeaderValue(message.fromName)}" <${safeFrom}>` : safeFrom });
  headers.push({ name: "To", value: safeTo });
  headers.push({ name: "Subject", value: sanitizeHeaderValue(message.subject) });
  headers.push({ name: "Message-ID", value: safeMessageId });
  headers.push({ name: "Date", value: new Date(nowMs).toUTCString() });
  headers.push({ name: "MIME-Version", value: "1.0" });
  headers.push({ name: "Return-Path", value: safeReturnPath });

  if (message.replyTo) {
    headers.push({ name: "Reply-To", value: sanitizeHeaderValue(message.replyTo) });
  }

  if (message.headers) {
    for (const [key, value] of Object.entries(message.headers)) {
      const safeKey = sanitizeHeaderValue(key);
      if (!safeKey || safeKey !== key) {
        console.warn(`[SMTP] Dropping custom header with unsafe name: ${JSON.stringify(key)}`);
        continue;
      }
      headers.push({ name: safeKey, value: sanitizeHeaderValue(String(value)) });
    }
  }

  const textContent = message.text || (message.html ? stripHtmlToText(message.html) : "");

  let body = "";
  if (message.html) {
    headers.push({ name: "Content-Type", value: `multipart/alternative; boundary="${boundary}"` });
    body += `--${boundary}\r\n`;
    body += `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n`;
    body += `${encodeQuotedPrintable(textContent)}\r\n`;
    body += `--${boundary}\r\n`;
    body += `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n`;
    body += `${encodeQuotedPrintable(message.html)}\r\n`;
    body += `--${boundary}--\r\n`;
  } else {
    headers.push({ name: "Content-Type", value: "text/plain; charset=utf-8" });
    body += `${normalizeCrlf(textContent)}\r\n`;
  }

  let headerBlock = "";
  for (const h of headers) {
    headerBlock += `${h.name}: ${h.value}\r\n`;
  }

  let dataBlock: string;
  const dkimSignatures: string[] = [];
  if (dkimPrivateKey && dkimSelector && sendingDomain) {
    try {
      dkimSignatures.push(signDkim(headers, body, sendingDomain, dkimSelector, dkimPrivateKey));
    } catch (err) {
      console.error(`[DKIM] Active signing failed in assembleEmailData: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (dkimPrivateKeyPending && dkimSelectorPending && sendingDomain) {
    try {
      // Independent signature with the pending selector. Both signatures
      // sign the SAME canonical headers (excluding any DKIM-Signature
      // header — signDkim never includes those in h=), so adding the
      // second signature does not invalidate the first.
      dkimSignatures.push(signDkim(headers, body, sendingDomain, dkimSelectorPending, dkimPrivateKeyPending));
    } catch (err) {
      console.error(`[DKIM] Pending signing failed in assembleEmailData: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (dkimSignatures.length > 0) {
    dataBlock = dkimSignatures.join("\r\n") + "\r\n" + headerBlock + "\r\n" + body + "\r\n.\r\n";
  } else {
    // Architect-flagged MEDIUM (2026-05-15): if creds were configured but
    // BOTH signers threw (bad PEM, malformed selector caught by SELECTOR_RE,
    // etc), the message goes out unsigned — at major receivers (Gmail/Yahoo)
    // a domain with strict DMARC alignment will get the message rejected or
    // quarantined. Failing closed isn't an option here (the alternative is
    // dropping every send for that node), so we log LOUDLY at error level
    // so a sustained zero-DKIM situation surfaces in pm2 logs and the
    // operator can disable that node before reputation craters. Quiet only
    // when no creds were configured at all (legacy nodes / dev).
    const hasAnyCreds =
      (!!dkimPrivateKey && !!dkimSelector) ||
      (!!dkimPrivateKeyPending && !!dkimSelectorPending);
    if (hasAnyCreds && sendingDomain) {
      console.error(
        `[DKIM] CRITICAL: outbound mail for ${sendingDomain} has 0 signatures despite configured keys ` +
        `(active=${dkimSelector ?? "none"}, pending=${dkimSelectorPending ?? "none"}). ` +
        `DMARC alignment WILL fail at receivers. Investigate the [DKIM] signing-failed lines above.`
      );
    }
    dataBlock = headerBlock + "\r\n" + body + "\r\n.\r\n";
  }

  const parsed: Record<string, string> = {};
  for (const h of headers) parsed[h.name.toLowerCase()] = h.value;

  return { dataBlock, headers, body, messageId: alignedMessageId, parsed };
}

// RFC 6376 §3.1: DKIM selector is a sub-domain — ALPHA/DIGIT/'-'/'.'.
// We additionally accept '_' since prior selectors used it and removing it
// would break in-flight rotations; the underscore is harmless inside an
// `s=` tag (no CRLF, no `;`, no whitespace). The guard is fail-closed:
// signDkim throws if a selector contains anything else, which the caller
// catches and logs WITHOUT failing the send (the OTHER selector still
// signs fine, and worst case the message goes out unsigned — better than
// CRLF-injecting the DKIM-Signature header from a malformed DB/CLI value).
const SELECTOR_RE = /^[A-Za-z0-9._-]{1,64}$/;
function signDkim(
  rawHeaders: Array<{ name: string; value: string }>,
  body: string,
  domain: string,
  selector: string,
  privateKey: string
): string {
  if (!SELECTOR_RE.test(selector)) {
    throw new Error(`invalid DKIM selector ${JSON.stringify(selector)} — must match ${SELECTOR_RE}`);
  }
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

    const poolConn = smtpPool.acquire(node.id);
    if (!poolConn) {
      return {
        success: false,
        error: `Node ${node.id} at max concurrency — throttled`,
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
      smtpPool.release(node.id, poolConn, false);
      return {
        success: true,
        messageId,
        provider: this.name,
        timestamp: new Date(),
      };
    } catch (error) {
      smtpPool.release(node.id, poolConn, true);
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
      10013: "mail.newyorkslot.com",
      10204: "mail.american777.com",
      10205: "mail.newfoundland777.com",
      10207: "mail.canada777.today",
      10210: "mail6.play-777-now.com",
      10182: "mail.canada777.store",
      10183: "mail8.play-777-now.com",
      10184: "mail9.play-777-now.com",
      10018: "mail10.play-777-now.com",
      10025: "mail.play-777-now.com",
      10026: "mail.newyorkslot.com",
      10027: "mail.american777.com",
      10028: "mail.canada777.today",
      10029: "mail.novascotia777.com",
      10030: "mail.newfoundland777.ca",
    };
    const HOST_PORT_HOSTNAME: Record<string, string> = {
      "51.255.201.106:25": "mail.play-777-now.com",
    };
    if (node.host && node.port) {
      const hostPortKey = `${node.host}:${node.port}`;
      if (HOST_PORT_HOSTNAME[hostPortKey]) {
        return HOST_PORT_HOSTNAME[hostPortKey];
      }
    }
    if (node.port && PORT_TO_HOSTNAME[node.port]) {
      return PORT_TO_HOSTNAME[node.port];
    }
    if (node.host && node.host !== "127.0.0.1" && node.host !== "localhost") {
      return node.host;
    }
    const fromDomain = this.getDkimSigningDomain("");
    if (fromDomain) return `mail.${fromDomain}`;
    return "mail2.play-777-now.com";
  }

  private async sendSmtpEmail(message: EmailMessage, node: Node): Promise<string> {
    return new Promise((resolve, reject) => {
      const ehloHost = this.getEhloHostname(node);
      const messageId = `<${Date.now()}.${Math.random().toString(36).substring(7)}@${ehloHost}>`;
      const password = this.getPassword(node);
      
      const connectHost = node.host || "127.0.0.1";
      const connectPort = node.port || 587;
      const isLocalhost = connectHost === "127.0.0.1" || connectHost === "localhost" || connectHost === "::1";

      // TLS cert validation (audit 2026-06-10): validate certs for REMOTE
      // relays so the SMTP leg cannot be MITM'd. Loopback relays (the OVH
      // box's own Postfix) legitimately present self-signed / hostname-
      // mismatched certs over a trusted local socket, so verification is
      // skipped there. Escape hatch for a remote relay with a self-signed
      // cert: SMTP_TLS_REJECT_UNAUTHORIZED=false (default is secure: true).
      const rejectUnauthorized = isLocalhost
        ? false
        : process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== "false";

      let socket: net.Socket | tls.TLSSocket = connectPort === 465 
        ? tls.connect(connectPort, connectHost, { servername: connectHost, rejectUnauthorized })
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
        const sendingDomain = this.getDkimSigningDomain(message.from);
        const assembled = assembleEmailData(message, {
          ehloHost,
          sendingDomain,
          dkimSelector: node.dkimSelector,
          dkimPrivateKey: node.dkimPrivateKey,
          dkimSelectorPending: node.dkimSelectorPending,
          dkimPrivateKeyPending: node.dkimPrivateKeyPending,
        });
        if (node.dkimPrivateKey && node.dkimSelector && sendingDomain) {
          const dual = node.dkimPrivateKeyPending && node.dkimSelectorPending
            ? ` + pending selector=${node.dkimSelectorPending} (dual-signed)`
            : "";
          console.log(`[DKIM] Signed with selector=${node.dkimSelector}, domain=${sendingDomain}${dual}`);
        }
        return assembled.dataBlock;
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
                servername: connectHost,
                rejectUnauthorized,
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
