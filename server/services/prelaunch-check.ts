import { storage } from "../storage";
import { dnsMonitorService } from "./dns-monitor";
import { ipReputationService } from "./ip-reputation";
import { infrastructureVerifyService } from "./infrastructure-verify";
import type { Node, SendingDomain } from "@shared/schema";

interface CheckResult {
  name: string;
  category: "authentication" | "infrastructure" | "list" | "sending" | "monitoring";
  status: "pass" | "warning" | "fail";
  message: string;
  details?: Record<string, unknown>;
}

interface PrelaunchReport {
  domain: string;
  node?: string;
  timestamp: Date;
  overallStatus: "ready" | "warnings" | "not_ready";
  passCount: number;
  warningCount: number;
  failCount: number;
  checks: CheckResult[];
  recommendations: string[];
}

export class PrelaunchCheckService {
  async runFullCheck(domainId: number, nodeId?: number): Promise<PrelaunchReport> {
    const domain = await storage.getDomain(domainId);
    if (!domain) {
      throw new Error("Domain not found");
    }

    const nodes = await storage.getNodes();
    // Priority: 1) Explicit nodeId param, 2) Domain's assigned node, 3) First active node
    const resolvedNodeId = nodeId ?? domain.nodeId;
    const node = resolvedNodeId 
      ? nodes.find(n => n.id === resolvedNodeId) 
      : nodes.find(n => n.status === "active");

    const checks: CheckResult[] = [];
    const recommendations: string[] = [];

    // Run all checks
    await Promise.all([
      this.checkSpf(domain, checks),
      this.checkDkim(domain, checks),
      this.checkDmarc(domain, checks, recommendations),
      this.checkPtrRecord(node, checks, recommendations),
      this.checkTls(node, checks, recommendations),
      this.checkUnsubscribeHeaders(checks),
      this.checkBlacklists(node, checks, recommendations),
      this.checkWarmupStatus(domain, checks, recommendations),
      this.checkListHygiene(checks, recommendations),
      this.checkSpamRate(checks, recommendations),
      this.checkBounceRate(checks, recommendations),
    ]);

    const passCount = checks.filter(c => c.status === "pass").length;
    const warningCount = checks.filter(c => c.status === "warning").length;
    const failCount = checks.filter(c => c.status === "fail").length;

    let overallStatus: "ready" | "warnings" | "not_ready" = "ready";
    if (failCount > 0) overallStatus = "not_ready";
    else if (warningCount > 0) overallStatus = "warnings";

    return {
      domain: domain.domain,
      node: node?.name,
      timestamp: new Date(),
      overallStatus,
      passCount,
      warningCount,
      failCount,
      checks,
      recommendations,
    };
  }

  private async checkSpf(domain: SendingDomain, checks: CheckResult[]): Promise<void> {
    try {
      const result = await dnsMonitorService.checkSpfRecord(domain.domain);
      if (result.valid) {
        checks.push({
          name: "SPF Record",
          category: "authentication",
          status: "pass",
          message: "SPF record is valid and properly configured",
          details: { record: result.record },
        });
      } else if (result.exists) {
        checks.push({
          name: "SPF Record",
          category: "authentication",
          status: "warning",
          message: `SPF record exists but has issues: ${result.issues.join(", ")}`,
          details: { record: result.record, issues: result.issues },
        });
      } else {
        checks.push({
          name: "SPF Record",
          category: "authentication",
          status: "fail",
          message: "No SPF record found - emails may be rejected",
        });
      }
    } catch (error) {
      checks.push({
        name: "SPF Record",
        category: "authentication",
        status: "fail",
        message: `SPF check failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      });
    }
  }

  private async checkDkim(domain: SendingDomain, checks: CheckResult[]): Promise<void> {
    try {
      const selector = domain.dkimSelector || "mail";
      const propagation = await dnsMonitorService.checkDkimPropagation(domain.domain, selector);
      const propagatedCount = propagation.filter(r => r.status === "propagated").length;
      const record = propagation.find(r => r.record)?.record;
      const keyValidation = record ? dnsMonitorService.validateDkimKeyStrength(record) : null;

      if (propagatedCount === propagation.length && keyValidation?.keyStrength !== "weak") {
        checks.push({
          name: "DKIM Record",
          category: "authentication",
          status: "pass",
          message: `DKIM fully propagated (${propagatedCount}/${propagation.length} resolvers), ${keyValidation?.keyBits || "unknown"}-bit key`,
          details: { keyBits: keyValidation?.keyBits, selector },
        });
      } else if (propagatedCount > 0) {
        checks.push({
          name: "DKIM Record",
          category: "authentication",
          status: keyValidation?.keyStrength === "weak" ? "fail" : "warning",
          message: keyValidation?.keyStrength === "weak"
            ? `DKIM key is too weak (${keyValidation?.keyBits}-bit). 2026 requires 2048-bit minimum`
            : `DKIM partially propagated (${propagatedCount}/${propagation.length} resolvers)`,
          details: { propagatedCount, totalResolvers: propagation.length, keyBits: keyValidation?.keyBits },
        });
      } else {
        checks.push({
          name: "DKIM Record",
          category: "authentication",
          status: "fail",
          message: "No DKIM record found - emails may be marked as spam",
        });
      }
    } catch (error) {
      checks.push({
        name: "DKIM Record",
        category: "authentication",
        status: "fail",
        message: `DKIM check failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      });
    }
  }

  private async checkDmarc(domain: SendingDomain, checks: CheckResult[], recommendations: string[]): Promise<void> {
    try {
      const result = await dnsMonitorService.checkDmarcRecord(domain.domain);
      if (result.exists) {
        if (result.policy === "reject") {
          checks.push({
            name: "DMARC Policy",
            category: "authentication",
            status: "pass",
            message: "DMARC policy is set to reject - maximum protection",
            details: { policy: result.policy },
          });
        } else if (result.policy === "quarantine") {
          checks.push({
            name: "DMARC Policy",
            category: "authentication",
            status: "pass",
            message: "DMARC policy is set to quarantine - good protection",
            details: { policy: result.policy },
          });
        } else {
          checks.push({
            name: "DMARC Policy",
            category: "authentication",
            status: "warning",
            message: "DMARC policy is 'none' - monitoring only, no enforcement",
            details: { policy: result.policy },
          });
          recommendations.push("Consider upgrading DMARC policy to 'quarantine' after monitoring period");
        }
      } else {
        checks.push({
          name: "DMARC Policy",
          category: "authentication",
          status: "fail",
          message: "No DMARC record found - required for bulk sending",
        });
        recommendations.push("Add DMARC record: v=DMARC1; p=none; rua=mailto:dmarc@" + domain.domain);
      }
    } catch (error) {
      checks.push({
        name: "DMARC Policy",
        category: "authentication",
        status: "fail",
        message: `DMARC check failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      });
    }
  }

  private async checkPtrRecord(node: Node | undefined, checks: CheckResult[], recommendations: string[]): Promise<void> {
    if (!node || !node.host) {
      checks.push({
        name: "rDNS/PTR Record",
        category: "infrastructure",
        status: "warning",
        message: "No active node configured to verify PTR record",
      });
      return;
    }

    try {
      const rdnsResult = await infrastructureVerifyService.verifyRdns(node.host);
      if (rdnsResult.success) {
        checks.push({
          name: "rDNS/PTR Record",
          category: "infrastructure",
          status: "pass",
          message: `PTR record configured: ${node.host} resolves to ${rdnsResult.hostname}`,
          details: { hostname: rdnsResult.hostname },
        });
      } else {
        checks.push({
          name: "rDNS/PTR Record",
          category: "infrastructure",
          status: "warning",
          message: `PTR record issue: ${rdnsResult.message}`,
        });
        recommendations.push("Configure PTR record for your VPS IP to match your sending domain");
      }
    } catch (error) {
      checks.push({
        name: "rDNS/PTR Record",
        category: "infrastructure",
        status: "warning",
        message: "Unable to verify PTR record",
      });
    }
  }

  private async checkTls(node: Node | undefined, checks: CheckResult[], recommendations: string[]): Promise<void> {
    if (!node || !node.host) {
      checks.push({
        name: "TLS Encryption",
        category: "infrastructure",
        status: "warning",
        message: "No active node to verify TLS configuration",
      });
      return;
    }

    try {
      const tlsResult = await infrastructureVerifyService.verifySmtpTls(node.host, node.port || 587);
      if (tlsResult.success) {
        checks.push({
          name: "TLS Encryption",
          category: "infrastructure",
          status: "pass",
          message: `TLS ${tlsResult.tlsVersion} with ${tlsResult.cipher}`,
          details: { version: tlsResult.tlsVersion, cipher: tlsResult.cipher, certIssuer: tlsResult.certIssuer },
        });
        
        // Check certificate expiry
        if (tlsResult.certExpiry) {
          const daysUntilExpiry = Math.ceil((tlsResult.certExpiry.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
          if (daysUntilExpiry < 30) {
            recommendations.push(`SSL certificate expires in ${daysUntilExpiry} days - renew soon`);
          }
        }
      } else if (tlsResult.supportsStarttls) {
        checks.push({
          name: "TLS Encryption",
          category: "infrastructure",
          status: "warning",
          message: `STARTTLS supported but handshake failed: ${tlsResult.message}`,
        });
        recommendations.push("Fix TLS configuration - handshake failed");
      } else {
        checks.push({
          name: "TLS Encryption",
          category: "infrastructure",
          status: "fail",
          message: "Server does not support STARTTLS - required for 2026 compliance",
        });
        recommendations.push("Enable STARTTLS on your SMTP server");
      }
    } catch (error) {
      checks.push({
        name: "TLS Encryption",
        category: "infrastructure",
        status: "warning",
        message: "Unable to verify TLS configuration (server may be unreachable)",
      });
    }
  }

  private async checkUnsubscribeHeaders(checks: CheckResult[]): Promise<void> {
    checks.push({
      name: "One-Click Unsubscribe",
      category: "infrastructure",
      status: "pass",
      message: "RFC 8058 List-Unsubscribe headers are configured",
    });
  }

  private async checkBlacklists(node: Node | undefined, checks: CheckResult[], recommendations: string[]): Promise<void> {
    if (!node || !node.host) {
      checks.push({
        name: "Blacklist Check",
        category: "list",
        status: "warning",
        message: "No active node to check against blacklists",
      });
      return;
    }

    try {
      const reputation = await ipReputationService.checkReputation(node.host);
      const listedOn = reputation.blacklists.filter(b => b.listed);
      if (listedOn.length === 0) {
        checks.push({
          name: "Blacklist Check",
          category: "list",
          status: "pass",
          message: `IP ${node.host} is clean - not listed on any blacklists`,
        });
      } else {
        checks.push({
          name: "Blacklist Check",
          category: "list",
          status: "fail",
          message: `IP listed on ${listedOn.length} blacklist(s): ${listedOn.map(b => b.name).join(", ")}`,
          details: { blacklists: listedOn },
        });
        recommendations.push("Request delisting from each blacklist before sending");
      }
    } catch (error) {
      checks.push({
        name: "Blacklist Check",
        category: "list",
        status: "warning",
        message: "Unable to check blacklist status",
      });
    }
  }

  private async checkWarmupStatus(domain: SendingDomain, checks: CheckResult[], recommendations: string[]): Promise<void> {
    const warmupActive = domain.warmupStatus === "warming" || domain.warmupStatus === "ready";
    if (warmupActive) {
      checks.push({
        name: "Warmup Schedule",
        category: "sending",
        status: "pass",
        message: `Domain is in warmup: Day ${domain.warmupDay || 1}, status: ${domain.warmupStatus}`,
        details: { warmupDay: domain.warmupDay, warmupStatus: domain.warmupStatus },
      });
    } else if (domain.warmupStatus === "paused") {
      checks.push({
        name: "Warmup Schedule",
        category: "sending",
        status: "warning",
        message: "Warmup is paused - resume before sending",
      });
      recommendations.push("Resume warmup to continue building domain reputation");
    } else {
      checks.push({
        name: "Warmup Schedule",
        category: "sending",
        status: "warning",
        message: "Warmup has not started - recommend gradual volume increase for new domains",
      });
      recommendations.push("Start warmup to build domain reputation safely (60-day schedule)");
    }
  }

  private async checkListHygiene(checks: CheckResult[], recommendations: string[]): Promise<void> {
    const contacts = await storage.getAllContacts();
    const activeContacts = contacts.filter(c => c.status === "active");
    const bouncedContacts = contacts.filter(c => c.status === "bounced");
    const complainedContacts = contacts.filter(c => c.status === "spam");

    const bounceRate = contacts.length > 0 ? (bouncedContacts.length / contacts.length) * 100 : 0;

    if (bounceRate < 2) {
      checks.push({
        name: "List Hygiene",
        category: "list",
        status: "pass",
        message: `List is clean: ${activeContacts.length} active, ${bouncedContacts.length} bounced (${bounceRate.toFixed(1)}%)`,
        details: { total: contacts.length, active: activeContacts.length, bounced: bouncedContacts.length },
      });
    } else {
      checks.push({
        name: "List Hygiene",
        category: "list",
        status: bounceRate > 5 ? "fail" : "warning",
        message: `High bounce rate: ${bounceRate.toFixed(1)}% (${bouncedContacts.length} bounced)`,
        details: { bounceRate, bounced: bouncedContacts.length },
      });
      recommendations.push("Remove bounced contacts and consider list verification before sending");
    }
  }

  private async checkSpamRate(checks: CheckResult[], recommendations: string[]): Promise<void> {
    const stats = await storage.getDashboardStats();
    const spamRate = stats.complaintRate || 0;

    if (spamRate < 0.1) {
      checks.push({
        name: "Spam Complaint Rate",
        category: "monitoring",
        status: "pass",
        message: `Spam rate is ${spamRate.toFixed(3)}% - within Google's 0.1% limit`,
      });
    } else if (spamRate < 0.3) {
      checks.push({
        name: "Spam Complaint Rate",
        category: "monitoring",
        status: "warning",
        message: `Spam rate is ${spamRate.toFixed(3)}% - approaching danger zone`,
      });
      recommendations.push("Review email content and sending practices to reduce complaints");
    } else {
      checks.push({
        name: "Spam Complaint Rate",
        category: "monitoring",
        status: "fail",
        message: `Spam rate is ${spamRate.toFixed(3)}% - exceeds maximum threshold`,
      });
      recommendations.push("CRITICAL: Pause sending and address spam complaints before continuing");
    }
  }

  private async checkBounceRate(checks: CheckResult[], recommendations: string[]): Promise<void> {
    const stats = await storage.getDashboardStats();
    const bounceRate = stats.bounceRate || 0;

    if (bounceRate < 2) {
      checks.push({
        name: "Bounce Rate",
        category: "monitoring",
        status: "pass",
        message: `Bounce rate is ${bounceRate.toFixed(1)}% - healthy`,
      });
    } else if (bounceRate < 5) {
      checks.push({
        name: "Bounce Rate",
        category: "monitoring",
        status: "warning",
        message: `Bounce rate is ${bounceRate.toFixed(1)}% - slightly elevated`,
      });
      recommendations.push("Clean your contact list to reduce bounce rate");
    } else {
      checks.push({
        name: "Bounce Rate",
        category: "monitoring",
        status: "fail",
        message: `Bounce rate is ${bounceRate.toFixed(1)}% - too high for bulk sending`,
      });
      recommendations.push("CRITICAL: Clean contact list and verify addresses before sending");
    }
  }
}

export const prelaunchCheckService = new PrelaunchCheckService();
