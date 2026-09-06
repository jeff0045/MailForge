import { XMLParser } from "fast-xml-parser";
import * as zlib from "zlib";
import * as tls from "tls";
import { storage } from "../storage";
import { alertSystem } from "./alert-system";
import { withRetry, RETRYABLE_IMAP_ERRORS } from "../utils/retry";
import type { DmarcMailbox, DmarcReport, DmarcSourceStat, InsertDmarcReport, InsertDmarcSourceStat } from "@shared/schema";

let ImapFlowClass: any = null;
async function getImapFlow() {
  if (!ImapFlowClass) {
    try {
      const mod = await import("imapflow");
      ImapFlowClass = mod.ImapFlow;
    } catch (err) {
      console.warn("[DMARC] imapflow module not available — DMARC IMAP features disabled");
      return null;
    }
  }
  return ImapFlowClass;
}

interface DmarcReportData {
  reportId: string;
  orgName: string;
  email: string;
  domain: string;
  dateRangeBegin: Date;
  dateRangeEnd: Date;
  policy: {
    domain: string;
    adkim: string;
    aspf: string;
    p: string;
    pct: number;
  };
  records: DmarcRecordData[];
}

interface DmarcRecordData {
  sourceIp: string;
  count: number;
  disposition: string;
  spfResult: string;
  dkimResult: string;
  spfAligned: boolean;
  dkimAligned: boolean;
  headerFrom: string;
  reverseDns?: string;
}

export class DmarcReportsService {
  private xmlParser: XMLParser;
  private isRunning = false;
  private intervalId: NodeJS.Timeout | null = null;

  constructor() {
    this.xmlParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
    });
  }

  getCredentials(): { host: string; port: number; user: string; password: string } | null {
    const host = process.env.DMARC_IMAP_HOST;
    const user = process.env.DMARC_IMAP_USER;
    const password = process.env.DMARC_IMAP_PASSWORD;
    const port = parseInt(process.env.DMARC_IMAP_PORT || "993", 10);

    if (!host || !user || !password) {
      return null;
    }

    return { host, port, user, password };
  }

  async fetchReports(mailbox?: DmarcMailbox): Promise<{ processed: number; errors: string[] }> {
    const credentials = this.getCredentials();
    if (!credentials) {
      return { processed: 0, errors: ["DMARC IMAP credentials not configured"] };
    }

    const ImapFlow = await getImapFlow();
    if (!ImapFlow) {
      return { processed: 0, errors: ["imapflow module not installed — DMARC IMAP features unavailable"] };
    }

    const client = new ImapFlow({
      host: credentials.host,
      port: credentials.port,
      secure: true,
      auth: {
        user: credentials.user,
        pass: credentials.password,
      },
      logger: false,
      tls: {
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
      },
    });

    const errors: string[] = [];
    let processed = 0;

    try {
      await withRetry(
        () => client.connect(),
        {
          maxAttempts: 3,
          initialDelayMs: 2000,
          retryableErrors: RETRYABLE_IMAP_ERRORS,
          onRetry: (attempt, error, delay) => {
            console.log(`[DMARC] IMAP connection attempt ${attempt} failed: ${error.message}. Retrying in ${Math.round(delay)}ms...`);
          },
        }
      );
      console.log("[DMARC] Connected to IMAP server");

      const folder = mailbox?.imapFolder || "INBOX";
      const lock = await client.getMailboxLock(folder);

      try {
        const lastSeenUid = mailbox?.lastSeenUid || 0;
        const searchCriteria = lastSeenUid > 0 ? { uid: `${lastSeenUid + 1}:*` } : { since: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) };

        for await (const message of client.fetch(searchCriteria, {
          uid: true,
          envelope: true,
          bodyStructure: true,
          source: true,
        })) {
          try {
            if (message.uid <= lastSeenUid) continue;

            const source = message.source?.toString() || "";
            const attachments = await this.extractAttachments(source);

            for (const attachment of attachments) {
              try {
                const xmlContent = await this.decompressAttachment(attachment.data, attachment.filename);
                if (xmlContent) {
                  const reportData = this.parseXml(xmlContent);
                  if (reportData) {
                    if (mailbox?.domainFilter && reportData.domain !== mailbox.domainFilter) {
                      continue;
                    }
                    await this.saveReport(reportData, mailbox?.id, xmlContent);
                    await this.checkForAnomalies(reportData);
                    processed++;
                    console.log(`[DMARC] Processed report ${reportData.reportId} for ${reportData.domain}`);
                  }
                }
              } catch (parseError) {
                errors.push(`Failed to parse attachment ${attachment.filename}: ${parseError}`);
              }
            }

            if (mailbox) {
              await storage.updateDmarcMailbox(mailbox.id, {
                lastSeenUid: message.uid,
                lastCheckTime: new Date(),
              });
            }
          } catch (msgError) {
            errors.push(`Failed to process message: ${msgError}`);
          }
        }
      } finally {
        lock.release();
      }

      await client.logout();
    } catch (error) {
      errors.push(`IMAP connection error: ${error}`);
      console.error("[DMARC] IMAP error:", error);
    }

    return { processed, errors };
  }

  private async extractAttachments(source: string): Promise<{ filename: string; data: Buffer }[]> {
    const attachments: { filename: string; data: Buffer }[] = [];
    
    const boundaryMatch = source.match(/boundary="([^"]+)"/i) || source.match(/boundary=([^\s;]+)/i);
    if (!boundaryMatch) return attachments;

    const boundary = boundaryMatch[1];
    const parts = source.split(`--${boundary}`);

    for (const part of parts) {
      const filenameMatch = part.match(/filename="?([^"\r\n]+)"?/i);
      if (!filenameMatch) continue;

      const filename = filenameMatch[1].trim();
      if (!filename.match(/\.(xml|zip|gz|gzip)$/i)) continue;

      const base64Match = part.match(/Content-Transfer-Encoding:\s*base64[\r\n]+([a-zA-Z0-9+/=\r\n]+)/i);
      if (base64Match) {
        const base64Data = base64Match[1].replace(/[\r\n\s]/g, "");
        attachments.push({
          filename,
          data: Buffer.from(base64Data, "base64"),
        });
      }
    }

    return attachments;
  }

  private async decompressAttachment(data: Buffer, filename: string): Promise<string | null> {
    try {
      if (filename.endsWith(".gz") || filename.endsWith(".gzip")) {
        return zlib.gunzipSync(data).toString("utf-8");
      } else if (filename.endsWith(".zip")) {
        // 2026-05-15: enable ZIP support. Yahoo + a few smaller mailbox
        // providers ship aggregate DMARC reports as .zip not .gz, and
        // the prior `return null` silently dropped every one of them.
        // adm-zip is a small pure-JS lib (no native deps); bundled into
        // dist/index.cjs via script/build.ts allowlist.
        //
        // Architect-flagged HIGH (2026-05-15 review): adm-zip is fully
        // synchronous and a malicious zip-bomb could decompress to GB
        // of data, blocking the event loop and starving the SMTP send
        // loop. DMARC reports in the wild are KB-range; legitimate
        // upper bound is single-digit MB even for high-volume senders.
        // We enforce three hard caps:
        //   (a) input buffer ≤ 5 MB    — raw .zip from the IMAP fetch
        //   (b) entry count ≤ 32       — real reports are 1-entry
        //   (c) decompressed size ≤ 25 MB — header-declared, checked
        //                                   BEFORE getData() so a
        //                                   bomb never materializes.
        // Any breach returns null (loud warn) instead of throwing —
        // the IMAP loop continues to the next message.
        const MAX_ZIP_INPUT = 5 * 1024 * 1024;
        const MAX_ENTRIES = 32;
        const MAX_DECOMPRESSED = 25 * 1024 * 1024;
        if (data.length > MAX_ZIP_INPUT) {
          console.warn(`[DMARC] ZIP ${filename} rejected: input size ${data.length} > ${MAX_ZIP_INPUT}`);
          return null;
        }
        const AdmZip = (await import("adm-zip")).default;
        const zip = new AdmZip(data);
        const entries = zip.getEntries();
        if (entries.length > MAX_ENTRIES) {
          console.warn(`[DMARC] ZIP ${filename} rejected: entry count ${entries.length} > ${MAX_ENTRIES}`);
          return null;
        }
        const xmlEntry = entries.find(e => !e.isDirectory && /\.xml$/i.test(e.entryName));
        if (!xmlEntry) {
          console.warn(`[DMARC] ZIP ${filename} contained no .xml entry (entries: ${entries.map(e => e.entryName).join(",")})`);
          return null;
        }
        // header.size is the uncompressed size declared in the central
        // directory. adm-zip exposes it via the entry header. Reject
        // BEFORE getData() so a zip-bomb is never allocated.
        const declared = xmlEntry.header?.size ?? 0;
        if (declared > MAX_DECOMPRESSED) {
          console.warn(`[DMARC] ZIP ${filename} entry ${xmlEntry.entryName} rejected: declared size ${declared} > ${MAX_DECOMPRESSED}`);
          return null;
        }
        return xmlEntry.getData().toString("utf-8");
      } else if (filename.endsWith(".xml")) {
        return data.toString("utf-8");
      }
    } catch (error) {
      console.error(`[DMARC] Decompression error for ${filename}:`, error);
    }
    return null;
  }

  parseXml(xmlContent: string): DmarcReportData | null {
    try {
      const parsed = this.xmlParser.parse(xmlContent);
      const feedback = parsed.feedback;
      if (!feedback) return null;

      const metadata = feedback.report_metadata || {};
      const policy = feedback.policy_published || {};
      const records = Array.isArray(feedback.record) ? feedback.record : [feedback.record].filter(Boolean);

      const reportData: DmarcReportData = {
        reportId: metadata.report_id || `unknown-${Date.now()}`,
        orgName: metadata.org_name || "Unknown",
        email: metadata.email || "",
        domain: policy.domain || "unknown",
        dateRangeBegin: new Date((metadata.date_range?.begin || 0) * 1000),
        dateRangeEnd: new Date((metadata.date_range?.end || 0) * 1000),
        policy: {
          domain: policy.domain || "",
          adkim: policy.adkim || "r",
          aspf: policy.aspf || "r",
          p: policy.p || "none",
          pct: parseInt(policy.pct || "100", 10),
        },
        records: [],
      };

      for (const record of records) {
        const row = record.row || {};
        const policyEval = row.policy_evaluated || {};
        const identifiers = record.identifiers || {};
        const authResults = record.auth_results || {};

        const spfResults = Array.isArray(authResults.spf) ? authResults.spf : [authResults.spf].filter(Boolean);
        const dkimResults = Array.isArray(authResults.dkim) ? authResults.dkim : [authResults.dkim].filter(Boolean);

        reportData.records.push({
          sourceIp: row.source_ip || "0.0.0.0",
          count: parseInt(row.count || "1", 10),
          disposition: policyEval.disposition || "none",
          spfResult: policyEval.spf || "fail",
          dkimResult: policyEval.dkim || "fail",
          spfAligned: policyEval.spf === "pass",
          dkimAligned: policyEval.dkim === "pass",
          headerFrom: identifiers.header_from || "",
          reverseDns: spfResults[0]?.domain || dkimResults[0]?.domain,
        });
      }

      return reportData;
    } catch (error) {
      console.error("[DMARC] XML parse error:", error);
      return null;
    }
  }

  private async saveReport(data: DmarcReportData, mailboxId: number | undefined, rawXml: string): Promise<void> {
    const existingReport = await storage.getDmarcReportByReportId(data.reportId);
    if (existingReport) {
      console.log(`[DMARC] Report ${data.reportId} already exists, skipping`);
      return;
    }

    const totalMessages = data.records.reduce((sum, r) => sum + r.count, 0);
    const passedMessages = data.records
      .filter(r => r.spfAligned || r.dkimAligned)
      .reduce((sum, r) => sum + r.count, 0);

    const reportInsert: InsertDmarcReport = {
      reportId: data.reportId,
      orgName: data.orgName,
      email: data.email,
      domain: data.domain,
      dateRangeBegin: data.dateRangeBegin,
      dateRangeEnd: data.dateRangeEnd,
      policyDomain: data.policy.domain,
      policyAdkim: data.policy.adkim,
      policyAspf: data.policy.aspf,
      policyP: data.policy.p,
      policyPct: data.policy.pct,
      totalMessages,
      passedMessages,
      failedMessages: totalMessages - passedMessages,
      mailboxId,
      rawXml,
    };

    const report = await storage.createDmarcReport(reportInsert);

    for (const record of data.records) {
      const statInsert: InsertDmarcSourceStat = {
        reportId: report.id,
        sourceIp: record.sourceIp,
        reverseDns: record.reverseDns,
        count: record.count,
        disposition: record.disposition,
        spfResult: record.spfResult,
        dkimResult: record.dkimResult,
        spfAligned: record.spfAligned,
        dkimAligned: record.dkimAligned,
        headerFrom: record.headerFrom,
      };
      await storage.createDmarcSourceStat(statInsert);
    }
  }

  private async checkForAnomalies(reportData: DmarcReportData): Promise<void> {
    const totalMessages = reportData.records.reduce((sum, r) => sum + r.count, 0);
    const failedMessages = reportData.records
      .filter(r => !r.spfAligned && !r.dkimAligned)
      .reduce((sum, r) => sum + r.count, 0);
    
    const failRate = totalMessages > 0 ? (failedMessages / totalMessages) * 100 : 0;

    if (failRate > 20 && failedMessages > 50) {
      await alertSystem.sendAlert({
        type: "dmarc_alignment_low",
        severity: "critical",
        title: "DMARC Alignment Spike Detected",
        message: `Report from ${reportData.orgName}: ${failRate.toFixed(1)}% of ${totalMessages} messages failed authentication. Possible spoofing attack or misconfiguration.`,
        resourceType: "domain",
        metadata: {
          domain: reportData.domain,
          orgName: reportData.orgName,
          failedMessages,
          totalMessages,
          failRate: failRate.toFixed(2),
        },
        timestamp: new Date(),
      });
    }

    const suspiciousIps = reportData.records
      .filter(r => !r.spfAligned && !r.dkimAligned && r.count > 10)
      .map(r => ({ ip: r.sourceIp, count: r.count }));

    if (suspiciousIps.length > 0) {
      const topSuspicious = suspiciousIps.sort((a, b) => b.count - a.count).slice(0, 5);
      await alertSystem.sendAlert({
        type: "blacklist_detected",
        severity: "warning",
        title: "Suspicious Sending IPs Detected",
        message: `Report from ${reportData.orgName}: Found ${suspiciousIps.length} unauthorized IPs sending as ${reportData.domain}. Top offenders: ${topSuspicious.map(s => `${s.ip} (${s.count} msgs)`).join(", ")}`,
        resourceType: "domain",
        metadata: {
          domain: reportData.domain,
          suspiciousIps: topSuspicious,
        },
        timestamp: new Date(),
      });
    }
  }

  async getSummary(domain?: string): Promise<{
    totalReports: number;
    totalMessages: number;
    alignmentRate: number;
    authBreakdown: {
      spfOnly: { passed: number; failed: number };
      dkimOnly: { passed: number; failed: number };
      bothPassed: number;
      bothFailed: number;
    };
    failingSources: { ip: string; count: number; spfAligned: boolean; dkimAligned: boolean; threatLevel: string }[];
    topSendingIps: { ip: string; count: number; reverseDns?: string; status: string }[];
    volumeTrend: { date: string; messages: number; passRate: number }[];
    recentReports: { orgName: string; domain: string; totalMessages: number; passedMessages: number; receivedAt: Date }[];
    policyProgression: { current: string; recommendation: string; readyForUpgrade: boolean };
  }> {
    const reports = await storage.getDmarcReports(domain);
    const stats = await storage.getDmarcSourceStats();

    const totalMessages = reports.reduce((sum, r) => sum + (r.totalMessages || 0), 0);
    const passedMessages = reports.reduce((sum, r) => sum + (r.passedMessages || 0), 0);
    const alignmentRate = totalMessages > 0 ? (passedMessages / totalMessages) * 100 : 100;

    let spfPassed = 0, spfFailed = 0, dkimPassed = 0, dkimFailed = 0;
    let bothPassed = 0, bothFailed = 0;
    
    for (const stat of stats) {
      const count = stat.count || 0;
      if (stat.spfAligned) spfPassed += count; else spfFailed += count;
      if (stat.dkimAligned) dkimPassed += count; else dkimFailed += count;
      if (stat.spfAligned && stat.dkimAligned) bothPassed += count;
      if (!stat.spfAligned && !stat.dkimAligned) bothFailed += count;
    }

    const failingSources = stats
      .filter(s => !s.spfAligned && !s.dkimAligned)
      .reduce((acc: { ip: string; count: number; spfAligned: boolean; dkimAligned: boolean; threatLevel: string }[], s) => {
        const existing = acc.find(a => a.ip === s.sourceIp);
        const count = s.count || 0;
        const threatLevel = count > 100 ? "high" : count > 10 ? "medium" : "low";
        if (existing) {
          existing.count += count;
          if (existing.count > 100) existing.threatLevel = "high";
          else if (existing.count > 10) existing.threatLevel = "medium";
        } else {
          acc.push({ ip: s.sourceIp, count, spfAligned: false, dkimAligned: false, threatLevel });
        }
        return acc;
      }, [])
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const topSendingIps = stats
      .reduce((acc: { ip: string; count: number; reverseDns?: string; passed: number }[], s) => {
        const existing = acc.find(a => a.ip === s.sourceIp);
        const count = s.count || 0;
        const passed = (s.spfAligned || s.dkimAligned) ? count : 0;
        if (existing) {
          existing.count += count;
          existing.passed += passed;
          if (!existing.reverseDns && s.reverseDns) existing.reverseDns = s.reverseDns;
        } else {
          acc.push({ ip: s.sourceIp, count, reverseDns: s.reverseDns || undefined, passed });
        }
        return acc;
      }, [])
      .sort((a, b) => b.count - a.count)
      .slice(0, 15)
      .map(s => ({
        ip: s.ip,
        count: s.count,
        reverseDns: s.reverseDns,
        status: s.passed === s.count ? "authorized" : s.passed > 0 ? "partial" : "unauthorized",
      }));

    const volumeByDate = reports.reduce((acc: Map<string, { messages: number; passed: number }>, r) => {
      const date = new Date(r.dateRangeBegin || Date.now()).toISOString().split("T")[0];
      const existing = acc.get(date) || { messages: 0, passed: 0 };
      existing.messages += r.totalMessages || 0;
      existing.passed += r.passedMessages || 0;
      acc.set(date, existing);
      return acc;
    }, new Map());

    const volumeTrend = Array.from(volumeByDate.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-30)
      .map(([date, data]) => ({
        date,
        messages: data.messages,
        passRate: data.messages > 0 ? (data.passed / data.messages) * 100 : 100,
      }));

    const currentPolicy = reports.length > 0 ? reports[0].policyP || "none" : "none";
    let recommendation = "Start with p=none to collect data";
    let readyForUpgrade = false;
    
    if (currentPolicy === "none" && alignmentRate >= 95 && totalMessages > 1000) {
      recommendation = "Ready to upgrade to p=quarantine";
      readyForUpgrade = true;
    } else if (currentPolicy === "quarantine" && alignmentRate >= 99 && totalMessages > 5000) {
      recommendation = "Ready to upgrade to p=reject";
      readyForUpgrade = true;
    } else if (currentPolicy === "reject") {
      recommendation = "Maximum enforcement achieved";
      readyForUpgrade = false;
    } else if (alignmentRate < 90) {
      recommendation = "Fix authentication issues before upgrading policy";
    }

    const recentReports = reports
      .sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime())
      .slice(0, 10)
      .map(r => ({
        orgName: r.orgName || "Unknown",
        domain: r.domain,
        totalMessages: r.totalMessages || 0,
        passedMessages: r.passedMessages || 0,
        receivedAt: r.receivedAt,
      }));

    return {
      totalReports: reports.length,
      totalMessages,
      alignmentRate,
      authBreakdown: {
        spfOnly: { passed: spfPassed, failed: spfFailed },
        dkimOnly: { passed: dkimPassed, failed: dkimFailed },
        bothPassed,
        bothFailed,
      },
      failingSources,
      topSendingIps,
      volumeTrend,
      recentReports,
      policyProgression: { current: currentPolicy, recommendation, readyForUpgrade },
    };
  }

  start(intervalMinutes: number = 60): void {
    if (this.isRunning) return;
    
    const credentials = this.getCredentials();
    if (!credentials) {
      console.log("[DMARC] IMAP credentials not configured, scheduler not started");
      return;
    }

    this.isRunning = true;
    console.log(`[DMARC] Starting scheduler with ${intervalMinutes} minute interval`);

    this.intervalId = setInterval(async () => {
      try {
        const mailboxes = await storage.getDmarcMailboxes();
        const activeMailbox = mailboxes.find(m => m.isActive);
        const result = await this.fetchReports(activeMailbox);
        console.log(`[DMARC] Scheduled fetch complete: ${result.processed} reports processed`);
        if (result.errors.length > 0) {
          console.warn("[DMARC] Errors:", result.errors);
        }
      } catch (error) {
        console.error("[DMARC] Scheduler error:", error);
      }
    }, intervalMinutes * 60 * 1000);
  }

  startDailyAt(hour: number = 4, minute: number = 0): void {
    if (this.isRunning) return;
    
    const credentials = this.getCredentials();
    if (!credentials) {
      console.log("[DMARC] IMAP credentials not configured, daily scheduler not started");
      return;
    }

    this.isRunning = true;
    console.log(`[DMARC] Starting daily scheduler at ${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")} UTC`);

    const scheduleNext = () => {
      const now = new Date();
      const nextRun = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        hour,
        minute,
        0,
        0
      ));

      if (nextRun <= now) {
        nextRun.setUTCDate(nextRun.getUTCDate() + 1);
      }

      const msUntilNext = nextRun.getTime() - now.getTime();
      console.log(`[DMARC] Next scheduled fetch at ${nextRun.toISOString()} (in ${Math.round(msUntilNext / 60000)} minutes)`);

      this.intervalId = setTimeout(async () => {
        try {
          console.log("[DMARC] Starting daily fetch at 04:00 UTC...");
          const mailboxes = await storage.getDmarcMailboxes();
          const activeMailbox = mailboxes.find(m => m.isActive);
          const result = await this.fetchReports(activeMailbox);
          console.log(`[DMARC] Daily fetch complete: ${result.processed} reports processed`);
          if (result.errors.length > 0) {
            console.warn("[DMARC] Errors:", result.errors);
          }
        } catch (error) {
          console.error("[DMARC] Daily scheduler error:", error);
        }
        scheduleNext();
      }, msUntilNext);
    };

    scheduleNext();
  }

  getNextScheduledRun(): { enabled: boolean; nextRun?: Date; schedule?: string } {
    if (!this.isRunning) {
      return { enabled: false };
    }
    
    const now = new Date();
    const next = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      4, 0, 0, 0
    ));
    if (next <= now) {
      next.setUTCDate(next.getUTCDate() + 1);
    }

    return {
      enabled: true,
      nextRun: next,
      schedule: "Daily at 04:00 UTC (0 4 * * *)",
    };
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.isRunning = false;
    console.log("[DMARC] Scheduler stopped");
  }
}

export const dmarcReportsService = new DmarcReportsService();
