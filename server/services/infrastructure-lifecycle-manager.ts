import { storage } from "../storage";
import { nodeHealthMonitor } from "./node-health-monitor";
import { bounceClassifier } from "./bounce-classifier";
import { telemetryCollector } from "./telemetry-collector";
import { cloudflareService } from "./cloudflare";
import { smartIpPoolManager } from "./smart-ip-pool-manager";
import { domainRotationEngine } from "./domain-rotation-engine";
import { reputationMonitor } from "./reputation-monitor";
import { circuitBreaker } from "./circuit-breaker";
import { scheduleDailyReports } from "./daily-report-generator";
import { WarmupScheduler } from "./warmup-scheduler";
import { getWarmupStepFromTotalSent, getWarmupDailyLimit } from "@shared/schema";

const warmupScheduler = new WarmupScheduler();
import { db } from "../db";
import { infraAuditRuns, ipReputationScores, ipActions, domainHealthEvents } from "@shared/schema";
import { eq, desc, and } from "drizzle-orm";
import dns from "dns";
import { promisify } from "util";

const resolve4 = promisify(dns.resolve4);
const resolveTxt = promisify(dns.resolveTxt);
const reverse = promisify(dns.reverse);

interface ReputationFactors {
  deliveryRate: number;
  bounceRate: number;
  complaintRate: number;
  blacklistClean: boolean;
  connectionHealth: number;
  warmupCompliance: number;
}

interface AuditFinding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  message: string;
  target: string;
}

interface AuditAction {
  action: string;
  target: string;
  reason: string;
}

const REPUTATION_WEIGHTS = {
  delivery: 0.30,
  bounce: 0.25,
  complaint: 0.15,
  blacklist: 0.15,
  connection: 0.10,
  engagement: 0.05,
};

const DRAIN_THRESHOLD = 30;
const WARNING_THRESHOLD = 50;
const HEALTHY_THRESHOLD = 70;

const BLACKLISTS = [
  "zen.spamhaus.org",
  "bl.spamcop.net",
  "b.barracudacentral.org",
  "dnsbl.sorbs.net",
  "psbl.surriel.com",
];

class InfrastructureLifecycleManager {
  private auditTimer: NodeJS.Timeout | null = null;
  private dnsAuditTimer: NodeJS.Timeout | null = null;
  private hourlyResetTimer: NodeJS.Timeout | null = null;
  private warmupSyncTimer: NodeJS.Timeout | null = null;
  private isRunning = false;

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;

    const AUDIT_INTERVAL = 24 * 60 * 60 * 1000;
    this.auditTimer = setInterval(() => {
      this.runDailyAudit().catch(err =>
        console.error("[InfraLifecycle] Daily audit failed:", err)
      );
    }, AUDIT_INTERVAL);

    const DNS_AUDIT_INTERVAL = 4 * 60 * 60 * 1000;
    this.dnsAuditTimer = setInterval(() => {
      this.runDnsAuthorityAudit().catch(err =>
        console.error("[InfraLifecycle] 4h DNS audit failed:", err)
      );
    }, DNS_AUDIT_INTERVAL);

    const HOURLY_RESET_INTERVAL = 60 * 60 * 1000;
    this.hourlyResetTimer = setInterval(() => {
      this.resetHourlySendCounts().catch(err =>
        console.error("[InfraLifecycle] Hourly send count reset failed:", err)
      );
    }, HOURLY_RESET_INTERVAL);

    setTimeout(() => {
      this.runDailyAudit().catch(err =>
        console.error("[InfraLifecycle] Initial audit failed:", err)
      );
    }, 60000);

    setTimeout(() => {
      this.runDnsAuthorityAudit().catch(err =>
        console.error("[InfraLifecycle] Initial DNS audit failed:", err)
      );
    }, 120000);

    setTimeout(() => {
      this.resetHourlySendCounts().catch(err =>
        console.error("[InfraLifecycle] Initial hourly reset failed:", err)
      );
    }, 10000);

    reputationMonitor.start();
    circuitBreaker.startAutoEvaluation();
    scheduleDailyReports();

    this.warmupSyncTimer = setInterval(() => {
      this.syncWarmupAndReactivate().catch(err =>
        console.error("[InfraLifecycle] Warmup sync failed:", err)
      );
    }, 30 * 60 * 1000);

    setTimeout(() => {
      this.syncWarmupAndReactivate().catch(err =>
        console.error("[InfraLifecycle] Initial warmup sync failed:", err)
      );
    }, 15000);

    console.log("[InfraLifecycle] Infrastructure Lifecycle Manager started - daily audits + 4h DNS authority checks + hourly reputation monitoring + 5min circuit breaker auto-evaluation + hourly sentThisHour reset + 30min warmup sync + daily delivery reports");
  }

  stop(): void {
    if (this.auditTimer) {
      clearInterval(this.auditTimer);
      this.auditTimer = null;
    }
    if (this.dnsAuditTimer) {
      clearInterval(this.dnsAuditTimer);
      this.dnsAuditTimer = null;
    }
    if (this.hourlyResetTimer) {
      clearInterval(this.hourlyResetTimer);
      this.hourlyResetTimer = null;
    }
    if (this.warmupSyncTimer) {
      clearInterval(this.warmupSyncTimer);
      this.warmupSyncTimer = null;
    }
    reputationMonitor.stop();
    circuitBreaker.stopAutoEvaluation();
    this.isRunning = false;
  }

  private async syncWarmupAndReactivate(): Promise<void> {
    try {
      const nodes = await storage.getNodes();
      let synced = 0;
      let reactivated = 0;

      for (const node of nodes) {
        if (node.warmupEnabled) {
          const correctStep = getWarmupStepFromTotalSent(node.warmupTotalSent || 0);
          const currentStep = node.warmupDay || 1;
          if (correctStep !== currentStep) {
            const newDailyLimit = getWarmupDailyLimit(correctStep);
            const newHourlyLimit = Math.max(10, Math.ceil(newDailyLimit / 12));
            await storage.updateNode(node.id, { warmupDay: correctStep, maxPerDay: newDailyLimit, maxPerHour: newHourlyLimit });
            console.log(`[WarmupSync] Node ${node.id} (${node.name}) step corrected: ${currentStep} → ${correctStep} (total sent: ${node.warmupTotalSent || 0}, new limit: ${newDailyLimit}/day)`);
            synced++;
          }
        }

        if (node.status === "paused" && node.warmupEnabled) {
          const cbState = circuitBreaker.getState(node.id);
          if (cbState.state === "open" && cbState.cooldownUntil && Date.now() >= cbState.cooldownUntil) {
            await storage.updateNode(node.id, { status: "active" }, { actor: "system:infrastructure-lifecycle-manager" });
            circuitBreaker.markNodeReactivated(node.id);
            console.log(`[WarmupSync] Auto-reactivated paused warmup node ${node.id} (${node.name}) — cooldown expired, grace period started`);
            reactivated++;
          }
        }
      }

      if (synced > 0 || reactivated > 0) {
        console.log(`[WarmupSync] Complete: ${synced} warmup steps corrected, ${reactivated} nodes auto-reactivated`);
      }
    } catch (err) {
      console.error("[WarmupSync] Failed:", err);
    }
  }

  private async resetHourlySendCounts(): Promise<void> {
    try {
      const nodes = await storage.getNodes();
      let resetCount = 0;
      for (const node of nodes) {
        if (node.sentThisHour && node.sentThisHour > 0) {
          await storage.updateNode(node.id, { sentThisHour: 0 });
          resetCount++;
        }
      }
      if (resetCount > 0) {
        console.log(`[InfraLifecycle] Hourly reset: cleared sentThisHour for ${resetCount} nodes`);
      }
    } catch (err) {
      console.error("[InfraLifecycle] Failed to reset hourly send counts:", err);
    }
  }

  async runDnsAuthorityAudit(): Promise<{
    domainsChecked: number;
    domainsHealthy: number;
    domainsFailed: number;
    issues: Array<{ domain: string; issues: string[] }>;
  }> {
    console.log("[InfraLifecycle] === 4-HOUR DNS AUTHORITY AUDIT STARTING ===");
    const startTime = Date.now();
    const domains = await storage.getDomains();
    let domainsHealthy = 0;
    let domainsFailed = 0;
    const allIssues: Array<{ domain: string; issues: string[] }> = [];

    for (const domain of domains) {
      try {
        const health = await this.checkDomainDnsHealth(domain);
        if (health.healthy) {
          domainsHealthy++;
          domainRotationEngine.recordSuccess(domain.id);
        } else {
          domainsFailed++;
          allIssues.push({ domain: domain.domain, issues: health.issues });

          // FIXME(schema): `severity` lives on prod's domain_health_events
          // table but isn't declared in shared/schema.ts. Cast until the
          // schema reconciliation pass adds it.
          await db.insert(domainHealthEvents).values({
            domainId: domain.id,
            eventType: "dns_failure",
            details: { issues: health.issues, critical: health.critical },
            severity: health.critical ? "critical" : "warning",
          } as any);

          domainRotationEngine.recordFailure(domain.id, `DNS audit: ${health.issues.join(", ")}`);

          if (health.critical) {
            console.warn(`[InfraLifecycle] DNS CRITICAL: ${domain.domain} — ${health.issues.join(", ")}`);
          }
        }
      } catch (err) {
        domainsFailed++;
        allIssues.push({ domain: domain.domain, issues: [`Audit error: ${err}`] });
      }
    }

    const duration = Date.now() - startTime;
    console.log(`[InfraLifecycle] === DNS AUDIT COMPLETE in ${duration}ms — ${domainsHealthy}/${domains.length} healthy ===`);

    return {
      domainsChecked: domains.length,
      domainsHealthy,
      domainsFailed,
      issues: allIssues,
    };
  }

  async runDailyAudit(): Promise<any> {
    console.log("[InfraLifecycle] === DAILY INFRASTRUCTURE AUDIT STARTING ===");
    const startTime = Date.now();

    const findings: AuditFinding[] = [];
    const actionsTaken: AuditAction[] = [];
    const recommendations: string[] = [];

    try {
      const nodes = await storage.getNodes();
      const domains = await storage.getDomains();

      const activeNodes = nodes.filter(n => n.status === "active" || n.status === "warmup");
      const smtpNodes = activeNodes.filter(n => n.type === "smtp");
      const apiNodes = activeNodes.filter(n => n.type !== "smtp");

      let healthyNodeCount = 0;
      let warningNodeCount = 0;
      let criticalNodeCount = 0;
      let healthyIpCount = 0;
      let totalIpCount = 0;
      let healthyDomainCount = 0;

      for (const node of nodes) {
        const snapshot = await nodeHealthMonitor.getNodeSnapshot(node.id);
        if (!snapshot) continue;

        if (snapshot.overallHealth === "healthy") healthyNodeCount++;
        else if (snapshot.overallHealth === "warning") warningNodeCount++;
        else criticalNodeCount++;

        if (snapshot.overallHealth === "critical" || snapshot.overallHealth === "offline") {
          findings.push({
            severity: "critical",
            message: `Node "${node.name}" is ${snapshot.overallHealth}: ${snapshot.issues.join(", ")}`,
            target: `node:${node.id}`,
          });
        }

        if (node.type === "smtp" && node.host) {
          totalIpCount++;
          const ipScore = await this.evaluateIpReputation(node.id, node.host, node);
          if (ipScore.overallScore >= HEALTHY_THRESHOLD) {
            healthyIpCount++;
          } else if (ipScore.overallScore < DRAIN_THRESHOLD) {
            findings.push({
              severity: "critical",
              message: `IP ${node.host} score ${ipScore.overallScore}/100 - below drain threshold (${DRAIN_THRESHOLD})`,
              target: `ip:${node.host}`,
            });

            const drainResult = await this.autoDrainIp(node, ipScore.overallScore, ipScore);
            if (drainResult.drained) {
              actionsTaken.push({
                action: "auto_drain",
                target: `node:${node.id} (${node.host})`,
                reason: drainResult.reason,
              });
            }
          } else if (ipScore.overallScore < WARNING_THRESHOLD) {
            findings.push({
              severity: "high",
              message: `IP ${node.host} score ${ipScore.overallScore}/100 - reputation declining`,
              target: `ip:${node.host}`,
            });
          }
        }
      }

      for (const domain of domains) {
        const dnsHealth = await this.checkDomainDnsHealth(domain);
        if (dnsHealth.healthy) {
          healthyDomainCount++;
        } else {
          findings.push({
            severity: dnsHealth.critical ? "critical" : "high",
            message: `Domain ${domain.domain}: ${dnsHealth.issues.join(", ")}`,
            target: `domain:${domain.id}`,
          });
        }

        if (domain.warmupStatus === "warming") {
          const warmupHealth = this.evaluateWarmupProgress(domain);
          if (warmupHealth.issue) {
            findings.push({
              severity: "medium",
              message: warmupHealth.issue,
              target: `domain:${domain.id}`,
            });
          }
        }
      }

      if (smtpNodes.length > 0) {
        const healthySmtp = smtpNodes.filter(n => {
          const now = new Date();
          return n.status === "active" && (!n.cooloffUntil || new Date(n.cooloffUntil) <= now);
        });
        if (healthySmtp.length === 0) {
          findings.push({
            severity: "critical",
            message: "ALL SMTP nodes are blocked or in cooloff - email delivery depends entirely on API providers",
            target: "infrastructure",
          });
          recommendations.push("Purchase new dedicated IPs from a different IP range to replace blocked SMTP nodes");
          recommendations.push("Consider adding additional API providers (SendGrid, Postmark) for redundancy");
        } else if (healthySmtp.length <= 2) {
          findings.push({
            severity: "high",
            message: `Only ${healthySmtp.length} SMTP node(s) operational - redundancy at risk`,
            target: "infrastructure",
          });
          recommendations.push("Add more SMTP nodes to increase delivery redundancy");
        }
      }

      const totalCapacity = activeNodes.reduce((sum, n) => sum + (n.maxPerDay || 0), 0);
      if (totalCapacity < 100000) {
        recommendations.push(`Current daily capacity is ${totalCapacity.toLocaleString()} - add more nodes to reach 500K/day target`);
      }

      const bounceStats = bounceClassifier.getStats();
      const totalSent = activeNodes.reduce((sum, n) => sum + (n.sentToday || 0), 0);
      const totalAttempts = totalSent + bounceStats.total;
      if (totalAttempts > 100) {
        const bounceRate = bounceStats.total / totalAttempts;
        if (bounceRate > 0.05) {
          findings.push({
            severity: "high",
            message: `Overall bounce rate ${(bounceRate * 100).toFixed(1)}% exceeds 5% threshold`,
            target: "infrastructure",
          });
          recommendations.push("Review contact lists for invalid addresses - consider running email verification");
        }
      }

      const auditResult = await db.insert(infraAuditRuns).values({
        runType: "daily",
        status: "completed",
        totalNodes: nodes.length,
        healthyNodes: healthyNodeCount,
        warningNodes: warningNodeCount,
        criticalNodes: criticalNodeCount,
        totalDomains: domains.length,
        domainsHealthy: healthyDomainCount,
        totalIps: totalIpCount,
        ipsHealthy: healthyIpCount,
        actionsTaken,
        findings,
        recommendations,
      }).returning();

      const duration = Date.now() - startTime;
      console.log(`[InfraLifecycle] === AUDIT COMPLETE in ${duration}ms ===`);
      console.log(`[InfraLifecycle] Nodes: ${healthyNodeCount} healthy, ${warningNodeCount} warning, ${criticalNodeCount} critical`);
      console.log(`[InfraLifecycle] IPs: ${healthyIpCount}/${totalIpCount} healthy`);
      console.log(`[InfraLifecycle] Domains: ${healthyDomainCount}/${domains.length} healthy`);
      console.log(`[InfraLifecycle] Findings: ${findings.length}, Actions: ${actionsTaken.length}`);

      return auditResult[0];
    } catch (error) {
      console.error("[InfraLifecycle] Audit error:", error);
      await db.insert(infraAuditRuns).values({
        runType: "daily",
        status: "failed",
        totalNodes: 0,
        healthyNodes: 0,
        warningNodes: 0,
        criticalNodes: 0,
        totalDomains: 0,
        domainsHealthy: 0,
        totalIps: 0,
        ipsHealthy: 0,
        findings: [{ severity: "critical", message: `Audit failed: ${error}`, target: "system" }],
      }).returning();
      throw error;
    }
  }

  async evaluateIpReputation(
    nodeId: number,
    ipAddress: string,
    node?: any
  ): Promise<{
    overallScore: number;
    factors: Record<string, { score: number; weight: number; detail: string }>;
    blacklistHits: string[];
    trend: string;
  }> {
    const factors: Record<string, { score: number; weight: number; detail: string }> = {};

    const deliveryScore = await this.calcDeliveryScore(nodeId, node);
    factors.delivery = { score: deliveryScore.score, weight: REPUTATION_WEIGHTS.delivery, detail: deliveryScore.detail };

    const bounceScore = await this.calcBounceScore(nodeId);
    factors.bounce = { score: bounceScore.score, weight: REPUTATION_WEIGHTS.bounce, detail: bounceScore.detail };

    const complaintScore = this.calcComplaintScore(nodeId);
    factors.complaint = { score: complaintScore.score, weight: REPUTATION_WEIGHTS.complaint, detail: complaintScore.detail };

    const blacklistResult = await this.checkBlacklists(ipAddress);
    const blScore = blacklistResult.hits.length === 0 ? 100 : Math.max(0, 100 - (blacklistResult.hits.length * 40));
    factors.blacklist = { score: blScore, weight: REPUTATION_WEIGHTS.blacklist, detail: blacklistResult.hits.length === 0 ? "Clean - no blacklist hits" : `Listed on: ${blacklistResult.hits.join(", ")}` };

    const connScore = this.calcConnectionScore(nodeId);
    factors.connection = { score: connScore.score, weight: REPUTATION_WEIGHTS.connection, detail: connScore.detail };

    const engScore = await this.calcEngagementScore(nodeId);
    factors.engagement = { score: engScore.score, weight: REPUTATION_WEIGHTS.engagement, detail: engScore.detail };

    const overallScore = Math.round(
      factors.delivery.score * REPUTATION_WEIGHTS.delivery +
      factors.bounce.score * REPUTATION_WEIGHTS.bounce +
      factors.complaint.score * REPUTATION_WEIGHTS.complaint +
      factors.blacklist.score * REPUTATION_WEIGHTS.blacklist +
      factors.connection.score * REPUTATION_WEIGHTS.connection +
      factors.engagement.score * REPUTATION_WEIGHTS.engagement
    );

    const existing = await db.select().from(ipReputationScores)
      .where(and(eq(ipReputationScores.nodeId, nodeId), eq(ipReputationScores.ipAddress, ipAddress)))
      .limit(1);

    let trend = "stable";
    if (existing.length > 0) {
      const prev = existing[0].overallScore;
      if (overallScore > prev + 5) trend = "improving";
      else if (overallScore < prev - 5) trend = "declining";
    }

    if (existing.length > 0) {
      await db.update(ipReputationScores)
        .set({
          overallScore,
          deliveryScore: factors.delivery.score,
          bounceScore: factors.bounce.score,
          complaintScore: factors.complaint.score,
          blacklistScore: factors.blacklist.score,
          connectionScore: factors.connection.score,
          engagementScore: factors.engagement.score,
          blacklistHits: blacklistResult.hits,
          factorBreakdown: factors,
          trend,
          lastEvaluatedAt: new Date(),
        })
        .where(eq(ipReputationScores.id, existing[0].id));
    } else {
      await db.insert(ipReputationScores).values({
        nodeId,
        ipAddress,
        overallScore,
        deliveryScore: factors.delivery.score,
        bounceScore: factors.bounce.score,
        complaintScore: factors.complaint.score,
        blacklistScore: factors.blacklist.score,
        connectionScore: factors.connection.score,
        engagementScore: factors.engagement.score,
        blacklistHits: blacklistResult.hits,
        factorBreakdown: factors,
        trend,
        lastEvaluatedAt: new Date(),
      });
    }

    return { overallScore, factors, blacklistHits: blacklistResult.hits, trend };
  }

  private async calcDeliveryScore(nodeId: number, node?: any): Promise<{ score: number; detail: string }> {
    const sentToday = node?.sentToday || 0;
    const errorsLast24h = telemetryCollector.getErrorsLast24h().filter(e => e.nodeId === nodeId);
    const sendsLast24h = telemetryCollector.getSendsLast1h().filter(s => s.nodeId === nodeId);

    const totalAttempts = sentToday + errorsLast24h.length;
    if (totalAttempts === 0) {
      return { score: 50, detail: "No sends yet - neutral score" };
    }

    const successRate = sentToday / totalAttempts;
    const score = Math.round(successRate * 100);
    return { score, detail: `${sentToday}/${totalAttempts} successful (${(successRate * 100).toFixed(1)}%)` };
  }

  private async calcBounceScore(nodeId: number): Promise<{ score: number; detail: string }> {
    const errors = telemetryCollector.getErrorsLast24h().filter(e => e.nodeId === nodeId);
    const hardBounces = errors.filter(e => /550|551|553|554.*delivery/i.test(e.error || ""));
    const totalErrors = errors.length;

    if (totalErrors === 0) return { score: 100, detail: "No bounces detected" };

    const bounceRatio = hardBounces.length / Math.max(totalErrors, 1);
    const score = Math.round(Math.max(0, 100 - (bounceRatio * 200)));
    return { score, detail: `${hardBounces.length} hard bounces out of ${totalErrors} errors` };
  }

  private calcComplaintScore(nodeId: number): { score: number; detail: string } {
    const errors = telemetryCollector.getErrorsLast24h().filter(e => e.nodeId === nodeId);
    const spamComplaints = errors.filter(e => /spam|complaint|abuse|unsolicited/i.test(e.error || ""));

    if (spamComplaints.length === 0) return { score: 100, detail: "No spam complaints" };

    const score = Math.round(Math.max(0, 100 - (spamComplaints.length * 20)));
    return { score, detail: `${spamComplaints.length} spam complaints detected` };
  }

  private calcConnectionScore(nodeId: number): { score: number; detail: string } {
    const errors = telemetryCollector.getErrorsLast1h().filter(e => e.nodeId === nodeId);
    const connectionErrors = errors.filter(e =>
      /ECONNREFUSED|ETIMEDOUT|ECONNRESET|connection.*refused|timeout|554.*access.*denied/i.test(e.error || "")
    );

    if (connectionErrors.length === 0) return { score: 100, detail: "Connections healthy" };

    const score = Math.round(Math.max(0, 100 - (connectionErrors.length * 5)));
    const accessDenied = connectionErrors.filter(e => /554.*access.*denied/i.test(e.error || ""));
    if (accessDenied.length > 0) {
      return { score: Math.min(score, 10), detail: `${accessDenied.length} access denied errors - IP likely blocked` };
    }
    return { score, detail: `${connectionErrors.length} connection errors in last hour` };
  }

  private async calcEngagementScore(nodeId: number): Promise<{ score: number; detail: string }> {
    return { score: 50, detail: "Engagement tracking via opens/clicks" };
  }

  async checkBlacklists(ipAddress: string): Promise<{ hits: string[]; checked: string[] }> {
    const hits: string[] = [];
    const checked: string[] = [];

    const parts = ipAddress.split(".").reverse().join(".");

    for (const bl of BLACKLISTS) {
      try {
        const lookup = `${parts}.${bl}`;
        await resolve4(lookup);
        hits.push(bl);
        checked.push(bl);
      } catch (err: any) {
        checked.push(bl);
      }
    }

    return { hits, checked };
  }

  private async autoDrainIp(
    node: any,
    score: number,
    reputationResult: any
  ): Promise<{ drained: boolean; reason: string }> {
    const reason = `Auto-drain: IP reputation score ${score}/100 below threshold ${DRAIN_THRESHOLD}. ` +
      `Factors: ${Object.entries(reputationResult.factors as Record<string, any>)
        .map(([k, v]: [string, any]) => `${k}=${v.score}`)
        .join(", ")}`;

    try {
      await storage.updateNode(node.id, {
        status: "paused",
        cooloffUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      }, { actor: "system:infrastructure-lifecycle-manager" });

      await db.insert(ipActions).values({
        nodeId: node.id,
        ipAddress: node.host,
        action: "auto_drain",
        reason,
        previousScore: score,
        automatedAction: true,
        result: "success",
        details: {
          factors: reputationResult.factors,
          blacklistHits: reputationResult.blacklistHits,
          drainedAt: new Date().toISOString(),
        },
      });

      console.log(`[InfraLifecycle] AUTO-DRAIN: Node ${node.id} (${node.name} / ${node.host}) paused - score ${score}`);
      return { drained: true, reason };
    } catch (error) {
      console.error(`[InfraLifecycle] Failed to drain node ${node.id}:`, error);
      return { drained: false, reason: `Drain failed: ${error}` };
    }
  }

  async activateIp(nodeId: number, reason: string): Promise<{ success: boolean; message: string }> {
    try {
      const node = await storage.getNode(nodeId);
      if (!node) return { success: false, message: "Node not found" };

      await storage.updateNode(nodeId, {
        status: "active",
        cooloffUntil: null,
      }, { actor: "operator:lifecycle-activate" });

      await db.insert(ipActions).values({
        nodeId,
        ipAddress: node.host,
        action: "activate",
        reason,
        automatedAction: false,
        result: "success",
      });

      console.log(`[InfraLifecycle] ACTIVATED: Node ${nodeId} (${node.name})`);
      return { success: true, message: `Node ${node.name} activated` };
    } catch (error) {
      return { success: false, message: `Activation failed: ${error}` };
    }
  }

  async drainIp(nodeId: number, reason: string): Promise<{ success: boolean; message: string }> {
    try {
      const node = await storage.getNode(nodeId);
      if (!node) return { success: false, message: "Node not found" };

      const prevScore = await db.select().from(ipReputationScores)
        .where(eq(ipReputationScores.nodeId, nodeId))
        .limit(1);

      await storage.updateNode(nodeId, {
        status: "paused",
        cooloffUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      }, { actor: "operator:lifecycle-drain" });

      await db.insert(ipActions).values({
        nodeId,
        ipAddress: node.host,
        action: "manual_drain",
        reason,
        previousScore: prevScore.length > 0 ? prevScore[0].overallScore : null,
        automatedAction: false,
        result: "success",
      });

      console.log(`[InfraLifecycle] DRAINED: Node ${nodeId} (${node.name}) - ${reason}`);
      return { success: true, message: `Node ${node.name} drained` };
    } catch (error) {
      return { success: false, message: `Drain failed: ${error}` };
    }
  }

  async addNewIp(data: {
    name: string;
    host: string;
    port?: number;
    username?: string;
    password?: string;
    maxPerDay?: number;
    enableWarmup?: boolean;
  }): Promise<{ success: boolean; nodeId?: number; message: string }> {
    try {
      const node = await storage.createNode({
        name: data.name,
        type: "smtp",
        host: data.host,
        port: data.port || 587,
        username: data.username || "",
        password: data.password || "",
        maxPerDay: data.maxPerDay || 2000,
        maxPerHour: Math.floor((data.maxPerDay || 2000) / 10),
        warmupEnabled: data.enableWarmup !== false,
        status: data.enableWarmup !== false ? "warmup" : "active",
        tier: 3,
      });

      await db.insert(ipActions).values({
        nodeId: node.id,
        ipAddress: data.host,
        action: "add_new",
        reason: `New IP added: ${data.name}`,
        automatedAction: false,
        result: "success",
        details: {
          warmupEnabled: data.enableWarmup !== false,
          maxPerDay: data.maxPerDay || 2000,
        },
      });

      await this.evaluateIpReputation(node.id, data.host, node);

      console.log(`[InfraLifecycle] NEW IP ADDED: Node ${node.id} (${data.name} / ${data.host})`);
      return { success: true, nodeId: node.id, message: `IP ${data.host} added as node ${node.id}` };
    } catch (error) {
      return { success: false, message: `Failed to add IP: ${error}` };
    }
  }

  async replaceIp(oldNodeId: number, newIpData: {
    name: string;
    host: string;
    port?: number;
    username?: string;
    password?: string;
  }): Promise<{ success: boolean; newNodeId?: number; message: string }> {
    const drainResult = await this.drainIp(oldNodeId, `Replaced with new IP ${newIpData.host}`);
    if (!drainResult.success) return { success: false, message: drainResult.message };

    const addResult = await this.addNewIp({
      ...newIpData,
      enableWarmup: true,
      maxPerDay: 2000,
    });

    if (addResult.success) {
      await db.insert(ipActions).values({
        nodeId: oldNodeId,
        ipAddress: newIpData.host,
        action: "replace",
        reason: `Replaced node ${oldNodeId} with new node ${addResult.nodeId}`,
        automatedAction: false,
        result: "success",
        details: { oldNodeId, newNodeId: addResult.nodeId },
      });
    }

    return addResult;
  }

  private async checkDomainDnsHealth(domain: any): Promise<{
    healthy: boolean;
    critical: boolean;
    issues: string[];
    spf: boolean;
    dkim: boolean;
    dmarc: boolean;
  }> {
    const issues: string[] = [];
    let spf = false;
    let dkim = false;
    let dmarc = false;
    let critical = false;

    try {
      const txtRecords = await resolveTxt(domain.domain);
      const flatRecords = txtRecords.map(r => r.join(""));

      const spfRecord = flatRecords.find(r => r.startsWith("v=spf1"));
      if (spfRecord) {
        spf = true;
      } else {
        issues.push("Missing SPF record");
        critical = true;
      }

      try {
        const selector = domain.dkimSelector || "mail";
        const dkimRecords = await resolveTxt(`${selector}._domainkey.${domain.domain}`);
        if (dkimRecords.length > 0) {
          dkim = true;
        } else {
          issues.push("DKIM record exists but is empty");
        }
      } catch {
        issues.push("Missing DKIM record");
        critical = true;
      }

      try {
        const dmarcRecords = await resolveTxt(`_dmarc.${domain.domain}`);
        const dmarcFlat = dmarcRecords.map(r => r.join(""));
        if (dmarcFlat.some(r => r.startsWith("v=DMARC1"))) {
          dmarc = true;
        } else {
          issues.push("DMARC record exists but is invalid");
        }
      } catch {
        issues.push("Missing DMARC record");
      }
    } catch {
      issues.push("DNS resolution failed for domain");
      critical = true;
    }

    return {
      healthy: issues.length === 0,
      critical,
      issues,
      spf,
      dkim,
      dmarc,
    };
  }

  private evaluateWarmupProgress(domain: any): { issue?: string } {
    const warmupDay = domain.warmupDay || 0;
    const sentToday = domain.sentToday || 0;
    const softLimit = domain.softDailyLimit || 0;

    if (softLimit > 0 && sentToday >= softLimit * 0.95) {
      return { issue: `Domain ${domain.domain} at warmup capacity (${sentToday}/${softLimit}) - may need manual review` };
    }

    if (warmupDay > 14 && sentToday < softLimit * 0.1 && softLimit > 100) {
      return { issue: `Domain ${domain.domain} under-utilizing warmup capacity (${sentToday}/${softLimit}) - sending too slowly may not build reputation` };
    }

    return {};
  }

  async getReputationScores(): Promise<any[]> {
    return db.select().from(ipReputationScores).orderBy(desc(ipReputationScores.overallScore));
  }

  async getAuditHistory(limit: number = 10): Promise<any[]> {
    return db.select().from(infraAuditRuns).orderBy(desc(infraAuditRuns.createdAt)).limit(limit);
  }

  async getActionHistory(limit: number = 50): Promise<any[]> {
    return db.select().from(ipActions).orderBy(desc(ipActions.createdAt)).limit(limit);
  }

  async getInfrastructureOverview(): Promise<any> {
    const nodes = await storage.getNodes();
    const domains = await storage.getDomains();
    const reputationScores = await this.getReputationScores();
    const lastAudit = await db.select().from(infraAuditRuns).orderBy(desc(infraAuditRuns.createdAt)).limit(1);
    const recentActions = await db.select().from(ipActions).orderBy(desc(ipActions.createdAt)).limit(10);

    const nodeOverview = await Promise.all(nodes.map(async (node) => {
      const reputation = reputationScores.find(r => r.nodeId === node.id);
      const snapshot = await nodeHealthMonitor.getNodeSnapshot(node.id);
      const now = new Date();
      const inCooloff = !!(node.cooloffUntil && new Date(node.cooloffUntil) > now);

      return {
        id: node.id,
        name: node.name,
        type: node.type,
        status: node.status,
        host: node.host,
        sentToday: node.sentToday || 0,
        maxPerDay: node.maxPerDay || 0,
        warmupEnabled: node.warmupEnabled,
        warmupDay: node.warmupDay || 0,
        warmupTotalSent: node.warmupTotalSent || 0,
        inCooloff,
        cooloffUntil: node.cooloffUntil,
        reputationScore: reputation?.overallScore ?? null,
        reputationTrend: reputation?.trend ?? "unknown",
        reputationFactors: reputation?.factorBreakdown ?? null,
        blacklistHits: reputation?.blacklistHits ?? [],
        healthStatus: snapshot?.overallHealth ?? "unknown",
        healthIssues: snapshot?.issues ?? [],
        connectionErrors: snapshot?.connectionErrors ?? 0,
      };
    }));

    const domainOverview = await Promise.all(domains.map(async (domain) => {
      const dnsHealth = await this.checkDomainDnsHealth(domain);
      return {
        id: domain.id,
        domain: domain.domain,
        warmupStatus: domain.warmupStatus,
        warmupDay: domain.warmupDay || 0,
        softDailyLimit: domain.softDailyLimit || 0,
        sentToday: domain.sentToday || 0,
        spfStatus: dnsHealth.spf ? "verified" : "missing",
        dkimStatus: dnsHealth.dkim ? "verified" : "missing",
        dmarcStatus: dnsHealth.dmarc ? "verified" : "missing",
        dnsHealthy: dnsHealth.healthy,
        dnsIssues: dnsHealth.issues,
      };
    }));

    const totalCapacity = nodes.filter(n => n.status === "active").reduce((sum, n) => sum + (n.maxPerDay || 0), 0);
    const totalSent = nodes.reduce((sum, n) => sum + (n.sentToday || 0), 0);
    const activeSmtp = nodes.filter(n => n.type === "smtp" && n.status === "active");
    const activeApi = nodes.filter(n => n.type !== "smtp" && n.status === "active");

    const poolStatus = await smartIpPoolManager.getPoolStatus();
    const reserveHealth = await smartIpPoolManager.checkReservePoolHealth();
    const domainRotation = await domainRotationEngine.getDomainRotationStatus();
    const monitorStatus = reputationMonitor.getMonitorStatus();
    const lastMonitorCheck = reputationMonitor.getLastCheckResult();
    const automationRulesList = await smartIpPoolManager.getAutomationRules();

    return {
      summary: {
        totalNodes: nodes.length,
        activeNodes: nodes.filter(n => n.status === "active").length,
        warmingNodes: nodes.filter(n => n.status === "warmup").length,
        pausedNodes: nodes.filter(n => n.status === "paused").length,
        totalDomains: domains.length,
        activeDomains: domainRotation.activeDomains,
        totalCapacity,
        totalSentToday: totalSent,
        utilization: totalCapacity > 0 ? Math.round((totalSent / totalCapacity) * 100) : 0,
        smtpNodes: activeSmtp.length,
        apiNodes: activeApi.length,
        avgReputationScore: reputationScores.length > 0
          ? Math.round(reputationScores.reduce((sum, r) => sum + r.overallScore, 0) / reputationScores.length)
          : null,
      },
      pool: {
        ...poolStatus,
        reserveAdequate: reserveHealth.adequate,
        reserveRecommendation: reserveHealth.recommendation,
      },
      domainRotation: {
        activeDomains: domainRotation.activeDomains,
        pausedDomains: domainRotation.pausedDomains,
        totalWeight: domainRotation.totalWeight,
        domains: domainRotation.domains,
      },
      monitor: {
        ...monitorStatus,
        lastCheck: lastMonitorCheck,
      },
      automationRules: automationRulesList,
      nodes: nodeOverview,
      domains: domainOverview,
      lastAudit: lastAudit[0] || null,
      recentActions,
    };
  }
}

export const infraLifecycleManager = new InfrastructureLifecycleManager();
