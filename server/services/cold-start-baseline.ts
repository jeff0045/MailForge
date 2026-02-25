import { storage } from "../storage";
import { ispThrottleManager } from "./isp-throttle-manager";
import { bounceClassifier } from "./bounce-classifier";
import { nodeHealthMonitor } from "./node-health-monitor";

export interface BaselineMetrics {
  nodeId: number;
  nodeName: string;
  startedAt: Date;
  completedAt: Date | null;
  durationHours: number;
  isActive: boolean;
  hourlySnapshots: HourlySnapshot[];
  summary: BaselineSummary | null;
}

interface HourlySnapshot {
  hour: number;
  timestamp: Date;
  totalSent: number;
  totalBounced: number;
  totalThrottled: number;
  ispBreakdown: Record<string, {
    sent: number;
    bounced: number;
    throttled: number;
    avgResponseMs: number;
  }>;
  bounceRate: number;
  throttleRate: number;
  connectionErrors: number;
}

interface BaselineSummary {
  totalSent: number;
  totalBounced: number;
  totalThrottled: number;
  overallBounceRate: number;
  overallThrottleRate: number;
  ispHealthScores: Record<string, number>;
  worstIsp: string | null;
  bestIsp: string | null;
  peakHour: number;
  recommendation: "healthy" | "caution" | "critical";
  issues: string[];
}

interface ActiveBaseline {
  nodeId: number;
  nodeName: string;
  startedAt: Date;
  snapshots: HourlySnapshot[];
  sentCount: number;
  bounceCount: number;
  throttleCount: number;
  ispSentCounts: Record<string, number>;
  ispBounceCounts: Record<string, number>;
  ispThrottleCounts: Record<string, number>;
  ispResponseTimes: Record<string, number[]>;
  connectionErrors: number;
}

const activeBaselines: Map<number, ActiveBaseline> = new Map();
const completedBaselines: Map<number, BaselineMetrics> = new Map();
const BASELINE_DURATION_HOURS = 24;

export class ColdStartBaselineRecorder {

  startBaseline(nodeId: number, nodeName: string): { success: boolean; error?: string } {
    if (activeBaselines.has(nodeId)) {
      return { success: false, error: `Baseline already active for node ${nodeId}` };
    }

    const baseline: ActiveBaseline = {
      nodeId,
      nodeName,
      startedAt: new Date(),
      snapshots: [],
      sentCount: 0,
      bounceCount: 0,
      throttleCount: 0,
      ispSentCounts: {},
      ispBounceCounts: {},
      ispThrottleCounts: {},
      ispResponseTimes: {},
      connectionErrors: 0,
    };

    activeBaselines.set(nodeId, baseline);
    console.log(`[cold-start] Baseline recording started for node ${nodeId} (${nodeName})`);
    return { success: true };
  }

  recordSend(nodeId: number, recipientEmail: string, responseTimeMs?: number): void {
    const baseline = activeBaselines.get(nodeId);
    if (!baseline) return;

    baseline.sentCount++;
    const isp = ispThrottleManager.getIspForEmail(recipientEmail);
    baseline.ispSentCounts[isp] = (baseline.ispSentCounts[isp] || 0) + 1;

    if (responseTimeMs !== undefined) {
      if (!baseline.ispResponseTimes[isp]) baseline.ispResponseTimes[isp] = [];
      baseline.ispResponseTimes[isp].push(responseTimeMs);
    }
  }

  recordBounce(nodeId: number, recipientEmail: string): void {
    const baseline = activeBaselines.get(nodeId);
    if (!baseline) return;

    baseline.bounceCount++;
    const isp = ispThrottleManager.getIspForEmail(recipientEmail);
    baseline.ispBounceCounts[isp] = (baseline.ispBounceCounts[isp] || 0) + 1;
  }

  recordThrottle(nodeId: number, recipientEmail: string): void {
    const baseline = activeBaselines.get(nodeId);
    if (!baseline) return;

    baseline.throttleCount++;
    const isp = ispThrottleManager.getIspForEmail(recipientEmail);
    baseline.ispThrottleCounts[isp] = (baseline.ispThrottleCounts[isp] || 0) + 1;
  }

  recordConnectionError(nodeId: number): void {
    const baseline = activeBaselines.get(nodeId);
    if (!baseline) return;
    baseline.connectionErrors++;
  }

  takeHourlySnapshot(nodeId: number): void {
    const baseline = activeBaselines.get(nodeId);
    if (!baseline) return;

    const elapsedHours = Math.floor((Date.now() - baseline.startedAt.getTime()) / (3600 * 1000));
    const ispBreakdown: Record<string, { sent: number; bounced: number; throttled: number; avgResponseMs: number }> = {};

    const allIsps = Array.from(new Set([
      ...Object.keys(baseline.ispSentCounts),
      ...Object.keys(baseline.ispBounceCounts),
      ...Object.keys(baseline.ispThrottleCounts),
    ]));

    for (const isp of allIsps) {
      const responseTimes = baseline.ispResponseTimes[isp] || [];
      const avgResponseMs = responseTimes.length > 0
        ? responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length
        : 0;

      ispBreakdown[isp] = {
        sent: baseline.ispSentCounts[isp] || 0,
        bounced: baseline.ispBounceCounts[isp] || 0,
        throttled: baseline.ispThrottleCounts[isp] || 0,
        avgResponseMs: Math.round(avgResponseMs),
      };
    }

    const snapshot: HourlySnapshot = {
      hour: elapsedHours,
      timestamp: new Date(),
      totalSent: baseline.sentCount,
      totalBounced: baseline.bounceCount,
      totalThrottled: baseline.throttleCount,
      ispBreakdown,
      bounceRate: baseline.sentCount > 0 ? baseline.bounceCount / baseline.sentCount : 0,
      throttleRate: baseline.sentCount > 0 ? baseline.throttleCount / baseline.sentCount : 0,
      connectionErrors: baseline.connectionErrors,
    };

    baseline.snapshots.push(snapshot);
    console.log(`[cold-start] Hour ${elapsedHours} snapshot for node ${nodeId}: sent=${baseline.sentCount}, bounced=${baseline.bounceCount}, throttled=${baseline.throttleCount}`);

    if (elapsedHours >= BASELINE_DURATION_HOURS) {
      this.completeBaseline(nodeId);
    }
  }

  completeBaseline(nodeId: number): BaselineMetrics | null {
    const baseline = activeBaselines.get(nodeId);
    if (!baseline) return null;

    const now = new Date();
    const durationHours = (now.getTime() - baseline.startedAt.getTime()) / (3600 * 1000);

    const allIsps = Array.from(new Set([
      ...Object.keys(baseline.ispSentCounts),
      ...Object.keys(baseline.ispBounceCounts),
      ...Object.keys(baseline.ispThrottleCounts),
    ]));

    const ispHealthScores: Record<string, number> = {};
    let worstIsp: string | null = null;
    let worstScore = 100;
    let bestIsp: string | null = null;
    let bestScore = 0;

    for (const isp of allIsps) {
      const sent = baseline.ispSentCounts[isp] || 0;
      const bounced = baseline.ispBounceCounts[isp] || 0;
      const throttled = baseline.ispThrottleCounts[isp] || 0;
      if (sent === 0) continue;

      const bounceRate = bounced / sent;
      const throttleRate = throttled / sent;
      let score = 100;
      score -= bounceRate * 500;
      score -= throttleRate * 200;
      score = Math.max(0, Math.min(100, score));
      ispHealthScores[isp] = Math.round(score);

      if (score < worstScore) { worstScore = score; worstIsp = isp; }
      if (score > bestScore) { bestScore = score; bestIsp = isp; }
    }

    const peakHour = baseline.snapshots.length > 0
      ? baseline.snapshots.reduce((max, s) => s.totalSent > max.totalSent ? s : max).hour
      : 0;

    const overallBounceRate = baseline.sentCount > 0 ? baseline.bounceCount / baseline.sentCount : 0;
    const overallThrottleRate = baseline.sentCount > 0 ? baseline.throttleCount / baseline.sentCount : 0;

    const issues: string[] = [];
    if (overallBounceRate > 0.02) issues.push(`High bounce rate: ${(overallBounceRate * 100).toFixed(1)}%`);
    if (overallThrottleRate > 0.05) issues.push(`High throttle rate: ${(overallThrottleRate * 100).toFixed(1)}%`);
    if (baseline.connectionErrors > 10) issues.push(`Excessive connection errors: ${baseline.connectionErrors}`);
    if (worstIsp && worstScore < 50) issues.push(`Critical ISP health: ${worstIsp} at ${worstScore}/100`);

    let recommendation: "healthy" | "caution" | "critical" = "healthy";
    if (issues.length > 2 || overallBounceRate > 0.05) recommendation = "critical";
    else if (issues.length > 0) recommendation = "caution";

    const summary: BaselineSummary = {
      totalSent: baseline.sentCount,
      totalBounced: baseline.bounceCount,
      totalThrottled: baseline.throttleCount,
      overallBounceRate,
      overallThrottleRate,
      ispHealthScores,
      worstIsp,
      bestIsp,
      peakHour,
      recommendation,
      issues,
    };

    const metrics: BaselineMetrics = {
      nodeId,
      nodeName: baseline.nodeName,
      startedAt: baseline.startedAt,
      completedAt: now,
      durationHours: Math.round(durationHours * 10) / 10,
      isActive: false,
      hourlySnapshots: baseline.snapshots,
      summary,
    };

    completedBaselines.set(nodeId, metrics);
    activeBaselines.delete(nodeId);
    console.log(`[cold-start] Baseline completed for node ${nodeId}: ${recommendation.toUpperCase()} - ${issues.length} issues found`);
    return metrics;
  }

  getActiveBaselines(): BaselineMetrics[] {
    const results: BaselineMetrics[] = [];
    for (const [nodeId, baseline] of Array.from(activeBaselines.entries())) {
      const durationHours = (Date.now() - baseline.startedAt.getTime()) / (3600 * 1000);
      results.push({
        nodeId,
        nodeName: baseline.nodeName,
        startedAt: baseline.startedAt,
        completedAt: null,
        durationHours: Math.round(durationHours * 10) / 10,
        isActive: true,
        hourlySnapshots: baseline.snapshots,
        summary: null,
      });
    }
    return results;
  }

  getCompletedBaselines(): BaselineMetrics[] {
    return Array.from(completedBaselines.values());
  }

  getBaseline(nodeId: number): BaselineMetrics | null {
    const active = activeBaselines.get(nodeId);
    if (active) {
      const durationHours = (Date.now() - active.startedAt.getTime()) / (3600 * 1000);
      return {
        nodeId,
        nodeName: active.nodeName,
        startedAt: active.startedAt,
        completedAt: null,
        durationHours: Math.round(durationHours * 10) / 10,
        isActive: true,
        hourlySnapshots: active.snapshots,
        summary: null,
      };
    }
    return completedBaselines.get(nodeId) || null;
  }

  isBaselineActive(nodeId: number): boolean {
    return activeBaselines.has(nodeId);
  }

  cancelBaseline(nodeId: number): boolean {
    if (activeBaselines.has(nodeId)) {
      activeBaselines.delete(nodeId);
      console.log(`[cold-start] Baseline cancelled for node ${nodeId}`);
      return true;
    }
    return false;
  }
}

export const coldStartBaseline = new ColdStartBaselineRecorder();
