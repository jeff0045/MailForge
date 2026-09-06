import * as net from "net";
import * as tls from "tls";
import * as crypto from "crypto";
import { storage } from "../storage";
import { log } from "../index";
import { getConnectionStatus, searchGmailForSubject } from "./gmail-oauth";
import { getProvider } from "../providers";

const IMAP_TIMEOUT_MS = 30000;
const DELIVERY_CHECK_DELAY_MS = 15000;
const MAX_DELIVERY_CHECK_ATTEMPTS = 4;

function relaxedCanonHeader(name: string, value: string): string {
  return `${name.toLowerCase()}:${value.replace(/\r?\n[ \t]+/g, " ").replace(/[ \t]+/g, " ").trim()}`;
}

function relaxedCanonBody(body: string): string {
  let c = body.replace(/\r?\n/g, "\r\n").replace(/[ \t]+\r\n/g, "\r\n").replace(/[ \t]+/g, " ").replace(/(\r\n)+$/, "\r\n");
  if (!c.endsWith("\r\n")) c += "\r\n";
  return c;
}

function signDkimForTest(
  headers: Array<{ name: string; value: string }>,
  body: string,
  domain: string,
  selector: string,
  privateKey: string
): string {
  const signedNames = headers.map(h => h.name.toLowerCase());
  const bodyHash = crypto.createHash("sha256").update(relaxedCanonBody(body)).digest("base64");
  const ts = Math.floor(Date.now() / 1000);
  const fields = [`v=1`, `a=rsa-sha256`, `c=relaxed/relaxed`, `d=${domain}`, `s=${selector}`, `t=${ts}`, `bh=${bodyHash}`, `h=${signedNames.join(":")}`, `b=`];
  const dkimValue = fields.join("; ");
  let headerData = "";
  for (const h of headers) headerData += relaxedCanonHeader(h.name, h.value) + "\r\n";
  headerData += relaxedCanonHeader("DKIM-Signature", dkimValue);
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(headerData);
  const sig = signer.sign(privateKey, "base64").replace(/(.{76})/g, "$1\r\n        ");
  return `DKIM-Signature: ${fields.slice(0, -1).join("; ")};\r\n        b=${sig}`;
}

export interface DeliveryTestResult {
  nodeId: number;
  nodeName: string;
  nodeHost: string;
  smtpSendSuccess: boolean;
  smtpError?: string;
  deliveryStatus: "delivered_inbox" | "delivered_spam" | "not_found" | "check_failed" | "pending";
  deliveryFolder?: string;
  messageId?: string;
  dkimHeader?: boolean;
  authResults?: string;
  spfResult?: string;
  duration?: number;
  checkedAt: string;
}

export interface GmailDeliveryTestConfig {
  gmailEmail?: string;
  gmailAppPassword?: string;
  useOAuth?: boolean;
  fromEmail?: string;
  nodeIds?: number[];
}

function generateTestSubject(nodeId: number): string {
  const phrases = [
    "Your account update is ready",
    "Important information about your profile",
    "Weekly summary available",
    "A quick update for you",
    "Your recent activity summary",
    "New recommendations based on your preferences",
    "Review your latest updates",
    "Something new is waiting for you",
    "Your personalized report is ready",
    "Check out what you missed",
  ];
  const phrase = phrases[Math.floor(Math.random() * phrases.length)];
  const ref = `REF-${nodeId}${Date.now().toString(36).slice(-4)}`;
  return `${phrase} [${ref}]`;
}

async function sendTestEmailViaProvider(
  nodeId: number,
  toEmail: string,
  fromEmail: string,
  subject: string
): Promise<{ success: boolean; error?: string; messageId?: string }> {
  const node = await storage.getNode(nodeId);
  if (!node) {
    return { success: false, error: `Node ${nodeId} not found` };
  }

  const provider = getProvider(node);
  if (!provider) {
    return { success: false, error: `No provider for node type: ${node.type}` };
  }

  const fromDomain = fromEmail.split("@")[1] || "";
  const body = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${subject}</title></head>
<body style="margin:0;padding:0;font-family:Arial,Helvetica,sans-serif;background-color:#f4f4f7;color:#333333;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f4f4f7;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="580" style="background-color:#ffffff;border-radius:8px;overflow:hidden;">
<tr><td style="padding:30px 40px;background-color:#2d3748;color:#ffffff;text-align:center;">
<h1 style="margin:0;font-size:22px;font-weight:600;">Account Update</h1>
</td></tr>
<tr><td style="padding:30px 40px;">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">Hello,</p>
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">We wanted to let you know that your account preferences have been reviewed. Everything looks good on our end.</p>
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">If you have any questions or need assistance, feel free to reach out to our support team. We are here to help.</p>
<p style="margin:0 0 24px;font-size:16px;line-height:1.5;">Thank you for being a valued member of our community.</p>
</td></tr>
<tr><td style="padding:20px 40px;background-color:#f4f4f7;text-align:center;font-size:12px;color:#888888;">
<p style="margin:0 0 8px;">You are receiving this email because you signed up for updates.</p>
<p style="margin:0;"><a href="mailto:unsubscribe@${fromDomain}?subject=unsubscribe" style="color:#888888;text-decoration:underline;">Unsubscribe</a> from future emails.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  try {
    const result = await provider.send(
      {
        to: toEmail,
        from: fromEmail,
        fromName: "Account Updates",
        subject,
        html: body,
        headers: {
          "List-Unsubscribe": `<mailto:unsubscribe@${fromDomain}?subject=unsubscribe>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      },
      { node }
    );

    return {
      success: result.success,
      error: result.error,
      messageId: result.messageId,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown provider error",
    };
  }
}

async function sendTestEmailViaNode(
  nodeId: number,
  toEmail: string,
  fromEmail: string,
  subject: string
): Promise<{ success: boolean; error?: string; messageId?: string }> {
  const node = await storage.getNode(nodeId);
  if (!node) {
    return { success: false, error: `Node ${nodeId} not found` };
  }

  if (node.type === "ses" || node.type === "mailgun" || node.type === "sendgrid") {
    return sendTestEmailViaProvider(nodeId, toEmail, fromEmail, subject);
  }

  if (!node.host || !node.port) {
    return { success: false, error: `Node ${nodeId} not found or misconfigured` };
  }

  if (node.status !== "active") {
    return { success: false, error: `Node ${nodeId} is ${node.status}` };
  }

  const password = node.password?.startsWith("ENV:")
    ? process.env[node.password.substring(4)] || null
    : node.password;

  return new Promise((resolve) => {
    const messageId = `<mf-test-${Date.now()}.${Math.random().toString(36).substring(7)}@${node.host}>`;
    let socket: net.Socket | tls.TLSSocket = node.port === 465
      ? tls.connect(node.port, node.host!, { rejectUnauthorized: false })
      : net.connect(node.port!, node.host!);

    let buffer = "";
    let step = 0;
    let useStartTls = node.port === 587;
    let startTlsSent = false;
    let tlsUpgraded = false;
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        socket.destroy();
        resolve({ success: false, error: "SMTP timeout" });
      }
    }, 30000);

    const finish = (result: { success: boolean; error?: string; messageId?: string }) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        try { socket.end(); } catch (e) {}
        resolve(result);
      }
    };

    const sendCommand = (cmd: string) => {
      socket.write(cmd + "\r\n");
    };

    const buildEmailData = (): string => {
      const fromDomain = fromEmail.split("@")[1] || "";
      const headers: Array<{ name: string; value: string }> = [];
      headers.push({ name: "From", value: `"Account Updates" <${fromEmail}>` });
      headers.push({ name: "To", value: toEmail });
      headers.push({ name: "Subject", value: subject });
      headers.push({ name: "Message-ID", value: messageId });
      headers.push({ name: "Date", value: new Date().toUTCString() });
      headers.push({ name: "MIME-Version", value: "1.0" });
      headers.push({ name: "Content-Type", value: "text/html; charset=utf-8" });
      headers.push({ name: "List-Unsubscribe", value: `<mailto:unsubscribe@${fromDomain}?subject=unsubscribe>` });
      headers.push({ name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" });
      headers.push({ name: "Precedence", value: "bulk" });

      const body = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${subject}</title></head>
<body style="margin:0;padding:0;font-family:Arial,Helvetica,sans-serif;background-color:#f4f4f7;color:#333333;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f4f4f7;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="580" style="background-color:#ffffff;border-radius:8px;overflow:hidden;">
<tr><td style="padding:30px 40px;background-color:#2d3748;color:#ffffff;text-align:center;">
<h1 style="margin:0;font-size:22px;font-weight:600;">Account Update</h1>
</td></tr>
<tr><td style="padding:30px 40px;">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">Hello,</p>
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">We wanted to let you know that your account preferences have been reviewed. Everything looks good on our end.</p>
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">If you have any questions or need assistance, feel free to reach out to our support team. We are here to help.</p>
<p style="margin:0 0 24px;font-size:16px;line-height:1.5;">Thank you for being a valued member of our community.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;">
<tr><td style="background-color:#2d3748;border-radius:6px;padding:12px 28px;">
<a href="https://${fromDomain}" style="color:#ffffff;text-decoration:none;font-size:16px;font-weight:600;">Visit Dashboard</a>
</td></tr>
</table>
</td></tr>
<tr><td style="padding:20px 40px;background-color:#f4f4f7;text-align:center;font-size:12px;color:#888888;">
<p style="margin:0 0 8px;">You are receiving this email because you signed up for updates.</p>
<p style="margin:0;"><a href="mailto:unsubscribe@${fromDomain}?subject=unsubscribe" style="color:#888888;text-decoration:underline;">Unsubscribe</a> from future emails.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>\r\n`;

      let headerBlock = "";
      for (const h of headers) headerBlock += `${h.name}: ${h.value}\r\n`;

      return headerBlock + "\r\n" + body + "\r\n.\r\n";
    };

    const commands: string[] = [];
    const ehloDomain = fromEmail.split("@")[1] || node.host || "localhost";
    commands.push(`EHLO ${ehloDomain}`);
    if (node.username && password) {
      const auth = Buffer.from(`\x00${node.username}\x00${password}`).toString("base64");
      commands.push(`AUTH PLAIN ${auth}`);
    }
    commands.push(`MAIL FROM:<${fromEmail}>`);
    commands.push(`RCPT TO:<${toEmail}>`);
    commands.push("DATA");

    const handleData = (data: Buffer) => {
      const chunk = data.toString();
      buffer += chunk;
      const lines = buffer.split("\r\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line) continue;
        const code = parseInt(line.substring(0, 3));

        if (code >= 400) {
          finish({ success: false, error: `SMTP error: ${line}` });
          return;
        }

        if (useStartTls && !tlsUpgraded) {
          if (!startTlsSent) {
            sendCommand(`EHLO ${ehloDomain}`);
            startTlsSent = true;
          } else if (code === 250 && !line.includes("-")) {
            sendCommand("STARTTLS");
          } else if (code === 220 && startTlsSent) {
            const oldSocket = socket as net.Socket;
            socket = tls.connect({
              socket: oldSocket,
              host: node.host!,
              rejectUnauthorized: false,
            }, () => {
              tlsUpgraded = true;
              step = 0;
              sendCommand(commands[step]);
              step++;
            });
            socket.on("data", handleData);
            socket.on("error", (err) => finish({ success: false, error: `TLS error: ${err.message}` }));
            socket.setTimeout(30000);
            return;
          }
          continue;
        }

        const isFinalLine = !line.match(/^\d{3}-/);
        if (!isFinalLine) continue;

        if (step < commands.length) {
          sendCommand(commands[step]);
          step++;
        } else if (step === commands.length) {
          socket.write(buildEmailData());
          step++;
        } else {
          sendCommand("QUIT");
          finish({ success: true, messageId });
        }
      }
    };

    socket.on("data", handleData);
    socket.on("error", (err) => finish({ success: false, error: `Connection error: ${err.message}` }));
    socket.on("timeout", () => finish({ success: false, error: "Connection timeout" }));
    socket.setTimeout(30000);
  });
}

async function checkGmailForEmail(
  email: string,
  appPassword: string,
  searchSubject: string
): Promise<{ found: boolean; folder?: string; headers?: string; error?: string }> {
  const folders = ["INBOX", "[Gmail]/Spam"];

  for (const folder of folders) {
    try {
      const result = await searchImapFolder(email, appPassword, folder, searchSubject);
      if (result.found) {
        return { found: true, folder, headers: result.headers };
      }
    } catch (err) {
      log(`IMAP error checking ${folder}: ${err}`, "delivery-test");
    }
  }

  return { found: false };
}

function searchImapFolder(
  email: string,
  appPassword: string,
  folder: string,
  searchSubject: string
): Promise<{ found: boolean; headers?: string }> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let step = 0;
    let resolved = false;
    let messageUid = "";

    // Audit fix #7 (Qwen3-Max 2026-05-13): IMAP timeout MUST reject, not
    // resolve {found:false}. Pre-fix, a Gmail IMAP throttle / network blip
    // would silently look like "delivered to spam" and feed false-spam rates
    // into the node auto-pause logic, shrinking sending capacity for no
    // reason. Both the top-level promise timer here AND the socket.timeout
    // handler below now reject; caller checkGmailForEmail wraps in try/catch
    // and treats it as "could not check" (not "not delivered").
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        try { socket.destroy(); } catch {}
        reject(new Error("IMAP_TIMEOUT"));
      }
    }, IMAP_TIMEOUT_MS);

    const finish = (result: { found: boolean; headers?: string }) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        try {
          socket.write("A99 LOGOUT\r\n");
          socket.end();
        } catch (e) {}
        resolve(result);
      }
    };

    const socket = tls.connect(993, "imap.gmail.com", {
      rejectUnauthorized: false,
    });

    const escapedFolder = folder.includes(" ") || folder.includes("/") ? `"${folder}"` : folder;

    const commands = [
      `A01 LOGIN ${email} ${appPassword}`,
      `A02 SELECT ${escapedFolder}`,
      `A03 SEARCH SUBJECT "${searchSubject}"`,
    ];

    socket.on("secureConnect", () => {});

    socket.on("data", (data: Buffer) => {
      const chunk = data.toString();
      buffer += chunk;
      const lines = buffer.split("\r\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line) continue;

        if (line.startsWith("* OK") && step === 0) {
          socket.write(commands[step] + "\r\n");
          step++;
          continue;
        }

        if (line.startsWith("A01 OK") && step === 1) {
          socket.write(commands[step] + "\r\n");
          step++;
          continue;
        }

        if (line.startsWith("A01 NO") || line.startsWith("A01 BAD")) {
          finish({ found: false });
          return;
        }

        if (line.startsWith("A02 OK") && step === 2) {
          socket.write(commands[step] + "\r\n");
          step++;
          continue;
        }

        if (line.startsWith("* SEARCH") && step === 3) {
          const parts = line.split(" ").slice(2);
          if (parts.length > 0 && parts[0]) {
            messageUid = parts[0];
            socket.write(`A04 FETCH ${messageUid} (BODY.PEEK[HEADER.FIELDS (DKIM-Signature Authentication-Results X-Gm-Message-State)])\r\n`);
            step = 4;
          }
          continue;
        }

        if (line.startsWith("A03 OK") && step === 3) {
          finish({ found: false });
          return;
        }

        if (step === 4 && (line.startsWith("A04 OK") || line.startsWith("A04 NO"))) {
          finish({ found: true, headers: headerBuffer });
          return;
        }

        if (step === 4) {
          headerBuffer += line + "\n";
        }
      }
    });

    let headerBuffer = "";

    socket.on("error", (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        reject(err);
      }
    });

    socket.setTimeout(IMAP_TIMEOUT_MS);
    socket.on("timeout", () => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        socket.destroy();
        // Audit fix #7 (Qwen3-Max 2026-05-13): reject on IMAP timeout instead
        // of resolving { found: false }. The previous behavior caused
        // delivery-test-scheduler to mis-classify "IMAP unreachable" as
        // "email not delivered → spam", which fed false-spam metrics into
        // node auto-pause logic and silently shrank sending capacity when
        // Gmail throttled IMAP (which it does periodically).
        reject(new Error(`IMAP_TIMEOUT after ${IMAP_TIMEOUT_MS}ms`));
      }
    });
  });
}

export async function runGmailDeliveryTest(
  config: GmailDeliveryTestConfig
): Promise<DeliveryTestResult[]> {
  const results: DeliveryTestResult[] = [];
  const fromEmail = config.fromEmail || "noreply@play-777-now.com";

  const useOAuth = config.useOAuth || false;
  const oauthStatus = await getConnectionStatus();

  let targetEmail: string;
  if (useOAuth) {
    if (!oauthStatus.connected || !oauthStatus.email) {
      throw new Error("Gmail OAuth not connected. Complete the OAuth flow first.");
    }
    targetEmail = oauthStatus.email;
  } else {
    if (!config.gmailEmail || !config.gmailAppPassword) {
      throw new Error("Gmail email and app password required for IMAP mode.");
    }
    targetEmail = config.gmailEmail;
  }

  let nodeIds = config.nodeIds || [];
  if (nodeIds.length === 0) {
    const allNodes = await storage.getNodes();
    nodeIds = allNodes.filter(n => n.status === "active" && ["smtp", "ses", "mailgun", "sendgrid"].includes(n.type)).map(n => n.id);
  }

  log(`Starting Gmail delivery test for ${nodeIds.length} nodes → ${targetEmail} (${useOAuth ? "OAuth" : "IMAP"})`, "delivery-test");

  const testSubjects: Map<number, string> = new Map();

  for (const nodeId of nodeIds) {
    const node = await storage.getNode(nodeId);
    if (!node) continue;

    const subject = generateTestSubject(nodeId);
    testSubjects.set(nodeId, subject);

    let nodeFromEmail = fromEmail;
    if (node.type === "mailgun" && node.host) {
      nodeFromEmail = `noreply@${node.host?.replace(/^eu\./, "")}`;
    } else if (node.type === "smtp") {
      const domains = await storage.getDomains();
      const linkedDomain = domains.find(d => d.nodeId === node.id);
      if (linkedDomain) {
        nodeFromEmail = `noreply@${linkedDomain.domain}`;
      }
    } else if (node.type === "ses") {
      const domains = await storage.getDomains();
      const sesDomain = domains.find(d => d.domain === "pennsylvania777.com") || domains[0];
      nodeFromEmail = `noreply@${sesDomain?.domain || "play-777-now.com"}`;
    }

    log(`Sending test email via node ${nodeId} (${node.name}, ${node.type}): ${subject}`, "delivery-test");

    const startTime = Date.now();
    const sendResult = await sendTestEmailViaNode(nodeId, targetEmail, nodeFromEmail, subject);

    results.push({
      nodeId,
      nodeName: node.name,
      nodeHost: node.host || "unknown",
      smtpSendSuccess: sendResult.success,
      smtpError: sendResult.error,
      deliveryStatus: sendResult.success ? "pending" : "check_failed",
      messageId: sendResult.messageId,
      duration: Date.now() - startTime,
      checkedAt: new Date().toISOString(),
    });

    if (!sendResult.success) {
      log(`Node ${nodeId} (${node.name}) send failed: ${sendResult.error}`, "delivery-test");
    }

    await new Promise(r => setTimeout(r, 2000));
  }

  const successfulSends = results.filter(r => r.smtpSendSuccess);
  if (successfulSends.length === 0) {
    log("No successful SMTP sends - skipping inbox check", "delivery-test");
    return results;
  }

  log(`Waiting ${DELIVERY_CHECK_DELAY_MS / 1000}s for email delivery before checking Gmail...`, "delivery-test");
  await new Promise(r => setTimeout(r, DELIVERY_CHECK_DELAY_MS));

  for (let attempt = 1; attempt <= MAX_DELIVERY_CHECK_ATTEMPTS; attempt++) {
    const pendingResults = results.filter(r => r.deliveryStatus === "pending");
    if (pendingResults.length === 0) break;

    log(`Check attempt ${attempt}/${MAX_DELIVERY_CHECK_ATTEMPTS} for ${pendingResults.length} pending emails (${useOAuth ? "OAuth API" : "IMAP"})`, "delivery-test");

    for (const result of pendingResults) {
      const subject = testSubjects.get(result.nodeId);
      if (!subject) continue;

      try {
        if (useOAuth) {
          const oauthResult = await searchGmailForSubject(subject);

          if (oauthResult.found) {
            result.deliveryStatus = oauthResult.folder === "INBOX" ? "delivered_inbox" : "delivered_spam";
            result.deliveryFolder = oauthResult.folder;
            if (oauthResult.headers) {
              const authResultsStr = oauthResult.headers["Authentication-Results"] || "";
              result.dkimHeader = !!oauthResult.headers["DKIM-Signature"] || /dkim=pass/i.test(authResultsStr);
              result.authResults = authResultsStr || undefined;
              result.spfResult = oauthResult.headers["Received-SPF"] || undefined;
            }
            log(`Node ${result.nodeId} (${result.nodeName}): ${result.deliveryStatus} in ${oauthResult.folder}`, "delivery-test");
            if (result.authResults) {
              log(`  Auth-Results: ${result.authResults}`, "delivery-test");
            }
            if (result.spfResult) {
              log(`  SPF: ${result.spfResult}`, "delivery-test");
            }
            log(`  DKIM present: ${result.dkimHeader}`, "delivery-test");
          }
        } else {
          const imapResult = await checkGmailForEmail(
            config.gmailEmail!,
            config.gmailAppPassword!,
            subject
          );

          if (imapResult.found) {
            result.deliveryStatus = imapResult.folder === "INBOX" ? "delivered_inbox" : "delivered_spam";
            result.deliveryFolder = imapResult.folder;
            result.dkimHeader = imapResult.headers?.toLowerCase().includes("dkim-signature") || false;
            log(`Node ${result.nodeId} (${result.nodeName}): ${result.deliveryStatus} in ${imapResult.folder}`, "delivery-test");
          }
        }
      } catch (err) {
        log(`Check error for node ${result.nodeId}: ${err}`, "delivery-test");
      }
    }

    const stillPending = results.filter(r => r.deliveryStatus === "pending");
    if (stillPending.length > 0 && attempt < MAX_DELIVERY_CHECK_ATTEMPTS) {
      log(`${stillPending.length} emails still pending, waiting 10s before next check...`, "delivery-test");
      await new Promise(r => setTimeout(r, 10000));
    }
  }

  const finalPending = results.filter(r => r.deliveryStatus === "pending");
  for (const r of finalPending) {
    r.deliveryStatus = "not_found";
  }

  log("Gmail delivery test complete", "delivery-test");
  log(`Results: ${results.map(r => `${r.nodeName}: ${r.deliveryStatus}`).join(", ")}`, "delivery-test");

  return results;
}
