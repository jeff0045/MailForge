import { storage } from "../storage";
import { db } from "../db";
import { ipReputationScores, ipActions } from "@shared/schema";
import { eq, desc } from "drizzle-orm";
import { smartIpPoolManager } from "./smart-ip-pool-manager";
import { domainRotationEngine } from "./domain-rotation-engine";
import { bounceClassifier } from "./bounce-classifier";
import { nodeHealthMonitor } from "./node-health-monitor";
import dns from "dns";
import { promisify } from "util";

const resolve4 = promisify(dns.resolve4);

const BLACKLISTS = [
  "zen.spamhaus.org",
  "bl.spamcop.net",
  "b.barracudacentral.org",
  "dnsbl.sorbs.net",
  "psbl.surriel.com",
];

const REPUTATION_WEIGHTS = {
  delivery: 0.30,
  bounce: 0.25,
  complaint: 0.15,
  blacklist: 0.15,
  connection: 0.10,
  engagement: 0.05,
};

// Reputation soft-drain (audit 2026-06-22). Scores <30 are fully drained (paused)
// elsewhere; the [30,60) warning band previously kept FULL traffic until the hard
// cutoff. Soft-drain throttles that band instead of cliff-dropping. OFF by default
// (deliverability change): operator opts in with REPUTATION_SOFT_DRAIN_ENABLED=true.
// The factor is a STATELESS function of the current score (never the prior factor)
// so it can never ratchet and auto-recovers to 1.00 as the score climbs back.
const SOFT_DRAIN_ENABLED = process.env.REPUTATION_SOFT_DRAIN_ENABLED === "true";

function scoreToThrottleFactor(score: number): number {
  if (score >= 60) return 1.0;   // healthy — full speed
  if (score >= 50) return 0.75;  // mild warning — 75%
  if (score >= 40) return 0.5;   // warning — 50%
  return 0.25;                    // [30,40) severe warning — 25% but still alive
}

interface MonitorCheckResult {
  timestamp: number;
  nodesChecked: number;
  domainsChecked: number;
  drainActions: number;
  promotions: number;
  recoveries: number;
  domainPauses: number;
  domainResumes: number;
  findings: string[];
}

class ReputationMonitor {
  private monitorTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private checkInterval = 60 * 60 * 1000;
  private lastCheckResult: MonitorCheckResult | null = null;
  private checkHistory: MonitorCheckResult[] = [];

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;

    this.monitorTimer = setInterval(() => {
      this.runHourlyCheck().catch(err =>
        console.error("[ReputationMonitor] Hourly check failed:", err)
      );
    }, this.checkInterval);

    setTimeout(() => {
      this.runHourlyCheck().catch(err =>
        console.error("[ReputationMonitor] Initial check failed:", err)
      );
    }, 120000);

    console.log("[ReputationMonitor] Started - hourly reputation checks enabled");
  }

  stop(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.isRunning = false;
  }

  async runHourlyCheck(): Promise<MonitorCheckResult> {
    console.log("[ReputationMonitor] === HOURLY CHECK STARTING ===");
    const startTime = Date.now();
    const findings: string[] = [];
    let drainActions = 0, promotions = 0, recoveries = 0, domainPauses = 0, domainResumes = 0;

    try {
      const nodes = await storage.getNodes();
      const smtpNodes = nodes.filter(n => n.type === "smtp" && (n.status === "active" || n.status === "warmup"));

      for (const node of smtpNodes) {
        if (!node.host) continue;

        const repResult = await this.evaluateNodeReputation(node);

        if (repResult.overallScore < 30 && node.status === "active") {
          await smartIpPoolManager.autoDrainByReputation(
            node.id, repResult.overallScore,
            `Hourly check: score ${repResult.overallScore}/100 below threshold`
          );
          drainActions++;
          findings.push(`DRAINED Node ${node.id} (${node.name}) - score ${repResult.overallScore}`);
        } else if (node.status === "active") {
          // Soft-drain throttle for the [30,60) warning band (and reset to 1.00 on
          // recovery). Recomputed from the CURRENT score every check => never
          // ratchets. No-op behaviorally unless REPUTATION_SOFT_DRAIN_ENABLED=true,
          // in which case routing multiplies effective caps by this factor.
          const desiredFactor = SOFT_DRAIN_ENABLED ? scoreToThrottleFactor(repResult.overallScore) : 1.0;
          const currentFactor = parseFloat(String((node as any).reputationThrottleFactor ?? "1.00"));
          if (Math.abs(currentFactor - desiredFactor) > 0.001) {
            await storage.updateNode(
              node.id,
              { reputationThrottleFactor: desiredFactor.toFixed(2) } as any,
              { actor: "system:reputation-monitor" }
            );
            findings.push(
              `THROTTLE Node ${node.id} (${node.name}) ${currentFactor.toFixed(2)}->${desiredFactor.toFixed(2)} (score ${repResult.overallScore})`
            );
          }
        }

        const ruleResult = await smartIpPoolManager.evaluateAutomationRules(node.id, {
          reputationScore: repResult.overallScore,
          bounceRate: repResult.bounceRate,
          blacklistCount: repResult.blacklistHits.length,
          warmupStep: node.warmupDay || 0,
          connectionErrors: repResult.connectionErrors,
        });

        if (ruleResult.triggered.length > 0) {
          findings.push(`Rules triggered for Node ${node.id}: ${ruleResult.triggered.join(", ")}`);
        }
      }

      const poolResult = await smartIpPoolManager.runPoolLifecycleCheck();
      promotions = poolResult.promotions.length;
      recoveries = poolResult.recoveries.length;

      if (poolResult.reserveHealth.recommendation) {
        findings.push(`RESERVE: ${poolResult.reserveHealth.recommendation}`);
      }

      const domainResult = await domainRotationEngine.autoPauseUnhealthyDomains();
      domainPauses = domainResult.paused.length;
      domainResumes = domainResult.resumed.length;

      for (const p of domainResult.paused) {
        findings.push(`DOMAIN PAUSED: ${p.domain} - ${p.reason}`);
      }
      for (const r of domainResult.resumed) {
        findings.push(`DOMAIN RESUMED: ${r.domain}`);
      }

      const result: MonitorCheckResult = {
        timestamp: Date.now(),
        nodesChecked: smtpNodes.length,
        domainsChecked: (await storage.getDomains()).length,
        drainActions,
        promotions,
        recoveries,
        domainPauses,
        domainResumes,
        findings,
      };

      this.lastCheckResult = result;
      this.checkHistory.push(result);
      if (this.checkHistory.length > 48) this.checkHistory.shift();

      const duration = Date.now() - startTime;
      console.log(`[ReputationMonitor] === CHECK COMPLETE in ${duration}ms ===`);
      console.log(`[ReputationMonitor] Drains: ${drainActions}, Promotions: ${promotions}, Recoveries: ${recoveries}`);
      console.log(`[ReputationMonitor] Domain pauses: ${domainPauses}, resumes: ${domainResumes}, findings: ${findings.length}`);

      return result;
    } catch (error) {
      console.error("[ReputationMonitor] Check error:", error);
      const result: MonitorCheckResult = {
        timestamp: Date.now(),
        nodesChecked: 0, domainsChecked: 0,
        drainActions: 0, promotions: 0, recoveries: 0,
        domainPauses: 0, domainResumes: 0,
        findings: [`Error: ${error}`],
      };
      this.lastCheckResult = result;
      return result;
    }
  }

  private async evaluateNodeReputation(node: any): Promise<{
    overallScore: number;
    bounceRate: number;
    blacklistHits: string[];
    connectionErrors: number;
    factors: Record<string, { score: number; weight: number; detail: string }>;
  }> {
    const factors: Record<string, { score: number; weight: number; detail: string }> = {};

    const sentToday = node.sentToday || 0;
    const maxPerDay = node.maxPerDay || 1;
    const utilizationRate = sentToday / maxPerDay;
    const deliveryScore = sentToday > 50 ? Math.min(100, Math.round(70 + utilizationRate * 30)) : 50;
    factors.delivery = { score: deliveryScore, weight: REPUTATION_WEIGHTS.delivery, detail: `${sentToday} sent today` };

    const bounceStats = bounceClassifier.getStats();
    const totalAttempts = sentToday + bounceStats.total;
    const bounceRate = totalAttempts > 0 ? (bounceStats.total / totalAttempts) * 100 : 0;
    const bounceScore = bounceRate === 0 ? 100 : bounceRate < 2 ? 90 : bounceRate < 5 ? 70 : bounceRate < 10 ? 40 : 10;
    factors.bounce = { score: bounceScore, weight: REPUTATION_WEIGHTS.bounce, detail: `${bounceRate.toFixed(1)}% bounce rate` };

    factors.complaint = { score: 90, weight: REPUTATION_WEIGHTS.complaint, detail: "Monitoring" };

    let blacklistHits: string[] = [];
    if (node.host) {
      blacklistHits = await this.quickBlacklistCheck(node.host);
    }
    const blScore = blacklistHits.length === 0 ? 100 : Math.max(0, 100 - blacklistHits.length * 40);
    factors.blacklist = { score: blScore, weight: REPUTATION_WEIGHTS.blacklist, detail: blacklistHits.length === 0 ? "Clean" : `Listed: ${blacklistHits.join(", ")}` };

    const snapshot = await nodeHealthMonitor.getNodeSnapshot(node.id);
    const connectionErrors = snapshot?.connectionErrors || 0;
    const connScore = connectionErrors === 0 ? 100 : connectionErrors < 3 ? 80 : connectionErrors < 10 ? 50 : 20;
    factors.connection = { score: connScore, weight: REPUTATION_WEIGHTS.connection, detail: `${connectionErrors} errors` };

    factors.engagement = { score: 60, weight: REPUTATION_WEIGHTS.engagement, detail: "Default" };

    const overallScore = Math.round(
      Object.values(factors).reduce((sum, f) => sum + f.score * f.weight, 0)
    );

    const trend = await this.calculateTrend(node.id, overallScore);

    await db.insert(ipReputationScores).values({
      nodeId: node.id,
      ipAddress: node.host || "",
      overallScore,
      deliveryScore: factors.delivery.score,
      bounceScore: factors.bounce.score,
      complaintScore: factors.complaint.score,
      blacklistScore: factors.blacklist.score,
      connectionScore: factors.connection.score,
      engagementScore: factors.engagement.score,
      blacklistHits,
      factorBreakdown: factors,
      trend,
      lastEvaluatedAt: new Date(),
    }).onConflictDoNothing();

    const existing = await db.select().from(ipReputationScores)
      .where(eq(ipReputationScores.nodeId, node.id)).limit(1);

    if (existing.length > 0) {
      await db.update(ipReputationScores).set({
        overallScore,
        deliveryScore: factors.delivery.score,
        bounceScore: factors.bounce.score,
        complaintScore: factors.complaint.score,
        blacklistScore: factors.blacklist.score,
        connectionScore: factors.connection.score,
        engagementScore: factors.engagement.score,
        blacklistHits,
        factorBreakdown: factors,
        trend,
        lastEvaluatedAt: new Date(),
      }).where(eq(ipReputationScores.nodeId, node.id));
    }

    return { overallScore, bounceRate, blacklistHits, connectionErrors, factors };
  }

  private async quickBlacklistCheck(ipAddress: string): Promise<string[]> {
    const hits: string[] = [];
    const parts = ipAddress.split(".").reverse().join(".");

    for (const bl of BLACKLISTS) {
      try {
        await resolve4(`${parts}.${bl}`);
        hits.push(bl);
      } catch {}
    }

    return hits;
  }

  private async calculateTrend(nodeId: number, currentScore: number): Promise<string> {
    const history = await db.select().from(ipReputationScores)
      .where(eq(ipReputationScores.nodeId, nodeId))
      .orderBy(desc(ipReputationScores.lastEvaluatedAt))
      .limit(3);

    if (history.length < 2) return "stable";

    const prevScore = history[0].overallScore;
    const diff = currentScore - prevScore;

    if (diff >= 10) return "improving";
    if (diff <= -10) return "declining";
    return "stable";
  }

  getLastCheckResult(): MonitorCheckResult | null {
    return this.lastCheckResult;
  }

  getCheckHistory(): MonitorCheckResult[] {
    return this.checkHistory;
  }

  getMonitorStatus(): {
    running: boolean;
    checkInterval: number;
    lastCheck: number | null;
    totalChecks: number;
  } {
    return {
      running: this.isRunning,
      checkInterval: this.checkInterval,
      lastCheck: this.lastCheckResult?.timestamp || null,
      totalChecks: this.checkHistory.length,
    };
  }
}

export const reputationMonitor = new ReputationMonitor();
