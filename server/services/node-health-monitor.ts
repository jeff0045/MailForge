import { storage } from "../storage";
import { ispThrottleManager } from "./isp-throttle-manager";
import { bounceClassifier } from "./bounce-classifier";
import dns from "dns";
import { promisify } from "util";

const resolveTxt = promisify(dns.resolveTxt);
const resolve4 = promisify(dns.resolve4);

const BLACKLISTS = [
  "zen.spamhaus.org",
  "bl.spamcop.net",
  "b.barracudacentral.org",
  "dnsbl.sorbs.net",
  "cbl.abuseat.org",
];

export interface NodeHealthSnapshot {
  nodeId: number;
  nodeName: string;
  timestamp: Date;
  smtpAvailable: boolean;
  avgRttMs: number | null;
  sentToday: number;
  dailyLimit: number;
  warmupDay: number | null;
  bounceRate: number;
  complaintRate: number;
  throttleEvents: number;
  blacklistHits: string[];
  deferredCount: number;
  connectionErrors: number;
  overallHealth: "healthy" | "warning" | "critical" | "offline";
  issues: string[];
}

export interface DeliverabilityReport {
  timestamp: Date;
  overallHealth: "healthy" | "warning" | "critical";
  totalSentToday: number;
  totalCapacity: number;
  utilizationPct: number;
  bounceMetrics: {
    totalBounceRate: number;
    hardBounceRate: number;
    softBounceRate: number;
    spamBlockRate: number;
    isHealthy: boolean;
    warnings: string[];
  };
  ispBreakdown: Record<string, {
    hourlyCount: number;
    dailyCount: number;
    hourlyLimit: number;
    dailyLimit: number;
    throttleEvents: number;
    inBackoff: boolean;
  }>;
  nodeSnapshots: NodeHealthSnapshot[];
  activeAlerts: string[];
}

interface ConnectionErrorTracker {
  count: number;
  lastError: string;
  lastAt: Date;
  resetAt: number;
}

const connectionErrors: Map<number, ConnectionErrorTracker> = new Map();
const rttHistory: Map<number, number[]> = new Map();
const MAX_RTT_SAMPLES = 50;

export class NodeHealthMonitor {

  recordConnectionError(nodeId: number, error: string): void {
    const now = Date.now();
    const dayEnd = new Date().setUTCHours(23, 59, 59, 999);
    let tracker = connectionErrors.get(nodeId);

    if (!tracker || now >= tracker.resetAt) {
      tracker = { count: 0, lastError: "", lastAt: new Date(), resetAt: dayEnd };
      connectionErrors.set(nodeId, tracker);
    }

    tracker.count++;
    tracker.lastError = error;
    tracker.lastAt = new Date();
  }

  recordRtt(nodeId: number, rttMs: number): void {
    let history = rttHistory.get(nodeId);
    if (!history) {
      history = [];
      rttHistory.set(nodeId, history);
    }
    history.push(rttMs);
    if (history.length > MAX_RTT_SAMPLES) {
      history.shift();
    }
  }

  getAverageRtt(nodeId: number): number | null {
    const history = rttHistory.get(nodeId);
    if (!history || history.length === 0) return null;
    return Math.round(history.reduce((s, v) => s + v, 0) / history.length);
  }

  getConnectionErrorCount(nodeId: number): number {
    const tracker = connectionErrors.get(nodeId);
    if (!tracker || Date.now() >= tracker.resetAt) return 0;
    return tracker.count;
  }

  async checkBlacklists(ipAddress: string): Promise<string[]> {
    const hits: string[] = [];
    const reversedIp = ipAddress.split(".").reverse().join(".");

    const checks = BLACKLISTS.map(async (bl) => {
      try {
        const lookup = `${reversedIp}.${bl}`;
        await resolve4(lookup);
        hits.push(bl);
      } catch (e) {
      }
    });

    await Promise.allSettled(checks);
    return hits;
  }

  async getNodeSnapshot(nodeId: number): Promise<NodeHealthSnapshot | null> {
    const node = await storage.getNode(nodeId);
    if (!node) return null;

    const issues: string[] = [];
    let overallHealth: "healthy" | "warning" | "critical" | "offline" = "healthy";

    if (node.status !== "active") {
      overallHealth = "offline";
      issues.push(`Node status: ${node.status}`);
    }

    const now = new Date();
    if (node.cooloffUntil && now < new Date(node.cooloffUntil)) {
      overallHealth = "warning";
      issues.push("Node in cooloff period");
    }

    const avgRtt = this.getAverageRtt(nodeId);
    if (avgRtt && avgRtt > 5000) {
      overallHealth = overallHealth === "offline" ? "offline" : "critical";
      issues.push(`High SMTP latency: ${avgRtt}ms avg`);
    } else if (avgRtt && avgRtt > 2000) {
      if (overallHealth === "healthy") overallHealth = "warning";
      issues.push(`Elevated SMTP latency: ${avgRtt}ms avg`);
    }

    const connErrors = this.getConnectionErrorCount(nodeId);
    if (connErrors > 10) {
      overallHealth = overallHealth === "offline" ? "offline" : "critical";
      issues.push(`${connErrors} connection errors today`);
    } else if (connErrors > 3) {
      if (overallHealth === "healthy") overallHealth = "warning";
      issues.push(`${connErrors} connection errors today`);
    }

    const ispStats = ispThrottleManager.getIspStats(nodeId);
    let totalThrottles = 0;
    for (const stat of Object.values(ispStats)) {
      totalThrottles += stat.throttleEvents;
    }
    if (totalThrottles > 5) {
      if (overallHealth === "healthy") overallHealth = "warning";
      issues.push(`${totalThrottles} ISP throttle events today`);
    }

    const dailyLimit = node.maxPerDay || 10000;
    const sentToday = node.sentToday || 0;
    const utilizationPct = sentToday / dailyLimit;
    if (utilizationPct > 0.95) {
      if (overallHealth === "healthy") overallHealth = "warning";
      issues.push(`Near daily capacity: ${(utilizationPct * 100).toFixed(0)}%`);
    }

    return {
      nodeId,
      nodeName: node.name,
      timestamp: new Date(),
      smtpAvailable: node.status === "active" && overallHealth !== "offline",
      avgRttMs: avgRtt,
      sentToday,
      dailyLimit,
      warmupDay: node.warmupEnabled ? (node.warmupDay || 1) : null,
      bounceRate: 0,
      complaintRate: 0,
      throttleEvents: totalThrottles,
      blacklistHits: [],
      deferredCount: 0,
      connectionErrors: connErrors,
      overallHealth,
      issues,
    };
  }

  async getDeliverabilityReport(): Promise<DeliverabilityReport> {
    const nodes = await storage.getNodes();
    const activeAlerts: string[] = [];

    const nodeSnapshots: NodeHealthSnapshot[] = [];
    let totalSentToday = 0;
    let totalCapacity = 0;

    for (const node of nodes) {
      const snapshot = await this.getNodeSnapshot(node.id);
      if (snapshot) {
        nodeSnapshots.push(snapshot);
        totalSentToday += snapshot.sentToday;
        totalCapacity += snapshot.dailyLimit;

        if (snapshot.overallHealth === "critical") {
          activeAlerts.push(`Node "${snapshot.nodeName}" is in critical state: ${snapshot.issues.join(", ")}`);
        }
      }
    }

    const bounceStats = bounceClassifier.getStats();
    const bounceMetrics = bounceClassifier.calculateBounceRate(totalSentToday || 1);

    if (!bounceMetrics.isHealthy) {
      activeAlerts.push(...bounceMetrics.warnings);
    }

    const ispBreakdown = ispThrottleManager.getIspStats();

    for (const [isp, stats] of Object.entries(ispBreakdown)) {
      if (stats.inBackoff) {
        activeAlerts.push(`ISP ${isp} is in throttle backoff`);
      }
    }

    const utilizationPct = totalCapacity > 0 ? totalSentToday / totalCapacity : 0;

    let overallHealth: "healthy" | "warning" | "critical" = "healthy";
    if (activeAlerts.length > 0) overallHealth = "warning";
    if (nodeSnapshots.some(s => s.overallHealth === "critical") || !bounceMetrics.isHealthy) {
      overallHealth = "critical";
    }

    return {
      timestamp: new Date(),
      overallHealth,
      totalSentToday,
      totalCapacity,
      utilizationPct,
      bounceMetrics,
      ispBreakdown,
      nodeSnapshots,
      activeAlerts,
    };
  }
}

export const nodeHealthMonitor = new NodeHealthMonitor();
