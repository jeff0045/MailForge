import * as net from "net";
import * as tls from "tls";
import { storage } from "../storage";
import { log } from "../index";

const IMAP_TIMEOUT_MS = 30000;
const DELIVERY_CHECK_DELAY_MS = 15000;
const MAX_DELIVERY_CHECK_ATTEMPTS = 4;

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
  duration?: number;
  checkedAt: string;
}

export interface GmailDeliveryTestConfig {
  gmailEmail: string;
  gmailAppPassword: string;
  fromEmail?: string;
  nodeIds?: number[];
}

function generateTestSubject(nodeId: number): string {
  const ts = Date.now();
  return `MF-DELIVERY-TEST-NODE${nodeId}-${ts}`;
}

async function sendTestEmailViaNode(
  nodeId: number,
  toEmail: string,
  fromEmail: string,
  subject: string
): Promise<{ success: boolean; error?: string; messageId?: string }> {
  const node = await storage.getNode(nodeId);
  if (!node || !node.host || !node.port) {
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
      let data = "";
      data += `From: "MailForge Test" <${fromEmail}>\r\n`;
      data += `To: ${toEmail}\r\n`;
      data += `Subject: ${subject}\r\n`;
      data += `Message-ID: ${messageId}\r\n`;
      data += `Date: ${new Date().toUTCString()}\r\n`;
      data += `MIME-Version: 1.0\r\n`;
      data += `X-MailForge-Test: delivery-check\r\n`;
      data += `Content-Type: text/html; charset=utf-8\r\n\r\n`;
      data += `<html><body>`;
      data += `<h2>MailForge Delivery Test</h2>`;
      data += `<p>Node: ${node.name} (${node.host})</p>`;
      data += `<p>Time: ${new Date().toISOString()}</p>`;
      data += `<p>Subject: ${subject}</p>`;
      data += `</body></html>\r\n`;
      data += "\r\n.\r\n";
      return data;
    };

    const commands: string[] = [];
    commands.push(`EHLO ${node.host}`);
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
            sendCommand(`EHLO ${node.host}`);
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

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        socket.destroy();
        resolve({ found: false });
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
        resolve({ found: false });
      }
    });
  });
}

export async function runGmailDeliveryTest(
  config: GmailDeliveryTestConfig
): Promise<DeliveryTestResult[]> {
  const results: DeliveryTestResult[] = [];
  const fromEmail = config.fromEmail || "noreply@play-777-now.com";

  let nodeIds = config.nodeIds || [];
  if (nodeIds.length === 0) {
    const allNodes = await storage.getNodes();
    nodeIds = allNodes.filter(n => n.status === "active" && n.type === "smtp").map(n => n.id);
  }

  log(`Starting Gmail delivery test for ${nodeIds.length} nodes → ${config.gmailEmail}`, "delivery-test");

  const testSubjects: Map<number, string> = new Map();

  for (const nodeId of nodeIds) {
    const node = await storage.getNode(nodeId);
    if (!node) continue;

    const subject = generateTestSubject(nodeId);
    testSubjects.set(nodeId, subject);

    log(`Sending test email via node ${nodeId} (${node.name}): ${subject}`, "delivery-test");

    const startTime = Date.now();
    const sendResult = await sendTestEmailViaNode(nodeId, config.gmailEmail, fromEmail, subject);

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
      log(`Node ${nodeId} (${node.name}) SMTP send failed: ${sendResult.error}`, "delivery-test");
    }

    await new Promise(r => setTimeout(r, 2000));
  }

  const successfulSends = results.filter(r => r.smtpSendSuccess);
  if (successfulSends.length === 0) {
    log("No successful SMTP sends - skipping IMAP check", "delivery-test");
    return results;
  }

  log(`Waiting ${DELIVERY_CHECK_DELAY_MS / 1000}s for email delivery before checking Gmail...`, "delivery-test");
  await new Promise(r => setTimeout(r, DELIVERY_CHECK_DELAY_MS));

  for (let attempt = 1; attempt <= MAX_DELIVERY_CHECK_ATTEMPTS; attempt++) {
    const pendingResults = results.filter(r => r.deliveryStatus === "pending");
    if (pendingResults.length === 0) break;

    log(`IMAP check attempt ${attempt}/${MAX_DELIVERY_CHECK_ATTEMPTS} for ${pendingResults.length} pending emails`, "delivery-test");

    for (const result of pendingResults) {
      const subject = testSubjects.get(result.nodeId);
      if (!subject) continue;

      try {
        const imapResult = await checkGmailForEmail(
          config.gmailEmail,
          config.gmailAppPassword,
          subject
        );

        if (imapResult.found) {
          result.deliveryStatus = imapResult.folder === "INBOX" ? "delivered_inbox" : "delivered_spam";
          result.deliveryFolder = imapResult.folder;
          result.dkimHeader = imapResult.headers?.toLowerCase().includes("dkim-signature") || false;
          log(`Node ${result.nodeId} (${result.nodeName}): ${result.deliveryStatus} in ${imapResult.folder}`, "delivery-test");
        }
      } catch (err) {
        log(`IMAP check error for node ${result.nodeId}: ${err}`, "delivery-test");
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
