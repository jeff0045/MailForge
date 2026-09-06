import { storage } from "../storage";
import type { Node } from "@shared/schema";
import { getWarmupDailyLimit, getWarmupStepFromTotalSent } from "@shared/schema";

export interface IpPoolStats {
  poolSize: number;
  totalDailyCapacity: number;
  usedToday: number;
  remainingToday: number;
  nodeStats: Array<{
    nodeId: number;
    name: string;
    ip: string;
    warmupDay: number;
    dailyLimit: number;
    sentToday: number;
    remaining: number;
    status: string;
    healthScore: number;
  }>;
}

export interface RotationResult {
  node: Node;
  reason: string;
}

const healthScores: Map<number, number> = new Map();
const consecutiveFailures: Map<number, number> = new Map();
const lastSuccessTime: Map<number, Date> = new Map();

const HEALTH_DECAY_RATE = 5;
const HEALTH_RECOVERY_RATE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;
const FAILURE_COOLOFF_MS = 15 * 60 * 1000;

export class IpPoolRotator {
  private roundRobinIndex: number = 0;

  async getVpsNodes(): Promise<Node[]> {
    const nodes = await storage.getNodes();
    return nodes.filter(n => n.type === "smtp" && n.status === "active");
  }

  getHealthScore(nodeId: number): number {
    return healthScores.get(nodeId) ?? 100;
  }

  recordSuccess(nodeId: number): void {
    const currentScore = this.getHealthScore(nodeId);
    healthScores.set(nodeId, Math.min(100, currentScore + HEALTH_RECOVERY_RATE));
    consecutiveFailures.set(nodeId, 0);
    lastSuccessTime.set(nodeId, new Date());
  }

  recordFailure(nodeId: number): void {
    const currentScore = this.getHealthScore(nodeId);
    healthScores.set(nodeId, Math.max(0, currentScore - HEALTH_DECAY_RATE));
    
    const failures = (consecutiveFailures.get(nodeId) || 0) + 1;
    consecutiveFailures.set(nodeId, failures);
  }

  isNodeHealthy(nodeId: number): boolean {
    const failures = consecutiveFailures.get(nodeId) || 0;
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      const lastSuccess = lastSuccessTime.get(nodeId);
      if (!lastSuccess) return false;
      const timeSinceSuccess = Date.now() - lastSuccess.getTime();
      if (timeSinceSuccess < FAILURE_COOLOFF_MS) {
        return false;
      }
      consecutiveFailures.set(nodeId, 0);
    }
    return true;
  }

  async getAvailableNodes(): Promise<Node[]> {
    const vpsNodes = await this.getVpsNodes();
    const now = new Date();
    
    const available: Node[] = [];
    
    for (const node of vpsNodes) {
      if (node.cooloffUntil && now < new Date(node.cooloffUntil)) {
        continue;
      }
      
      if (!this.isNodeHealthy(node.id)) {
        continue;
      }
      
      let dailyLimit = node.maxPerDay || 10000;
      if (node.warmupEnabled) {
        const warmupStep = this.calculateWarmupDay(node);
        dailyLimit = getWarmupDailyLimit(warmupStep);
      }
      
      const remaining = dailyLimit - (node.sentToday || 0);
      if (remaining > 0) {
        available.push(node);
      }
    }
    
    return available;
  }

  private calculateWarmupDay(node: Node): number {
    if (!node.warmupEnabled) return 0;
    const totalSent = node.warmupTotalSent || 0;
    return getWarmupStepFromTotalSent(totalSent);
  }

  async selectNextNode(strategy: "round_robin" | "least_used" | "highest_capacity" | "healthiest" = "round_robin"): Promise<RotationResult | null> {
    const available = await this.getAvailableNodes();
    if (available.length === 0) return null;

    let selected: Node;
    let reason: string;

    switch (strategy) {
      case "least_used": {
        selected = available.reduce((best, current) => {
          const bestUsage = (best.sentToday || 0) / (best.maxPerDay || 10000);
          const currentUsage = (current.sentToday || 0) / (current.maxPerDay || 10000);
          return currentUsage < bestUsage ? current : best;
        });
        reason = `Least used IP (${selected.sentToday || 0} sent today)`;
        break;
      }

      case "highest_capacity": {
        selected = available.reduce((best, current) => {
          const bestRemaining = this.getNodeRemaining(best);
          const currentRemaining = this.getNodeRemaining(current);
          return currentRemaining > bestRemaining ? current : best;
        });
        reason = `Highest remaining capacity (${this.getNodeRemaining(selected)} remaining)`;
        break;
      }

      case "healthiest": {
        selected = available.reduce((best, current) => {
          const bestHealth = this.getHealthScore(best.id);
          const currentHealth = this.getHealthScore(current.id);
          return currentHealth > bestHealth ? current : best;
        });
        reason = `Healthiest IP (score: ${this.getHealthScore(selected.id)})`;
        break;
      }

      case "round_robin":
      default: {
        selected = available[this.roundRobinIndex % available.length];
        this.roundRobinIndex++;
        reason = `Round-robin rotation (index: ${this.roundRobinIndex - 1})`;
        break;
      }
    }

    return { node: selected, reason };
  }

  async selectNodeForRecipient(
    recipientEmail: string,
    strategy: "round_robin" | "least_used" | "highest_capacity" | "healthiest" = "round_robin"
  ): Promise<RotationResult | null> {
    const domain = recipientEmail.split("@")[1]?.toLowerCase();
    const isGmail = ["gmail.com", "googlemail.com"].includes(domain);

    if (isGmail) {
      const available = await this.getAvailableNodes();
      const warmingNodes = available.filter(n => n.warmupEnabled && this.calculateWarmupDay(n) <= 30);
      
      if (warmingNodes.length > 0) {
        const selected = warmingNodes.reduce((best, current) => {
          const bestDay = this.calculateWarmupDay(best);
          const currentDay = this.calculateWarmupDay(current);
          return currentDay < bestDay ? current : best;
        });
        return { 
          node: selected, 
          reason: `Gmail recipient - using warming IP (Day ${this.calculateWarmupDay(selected)})` 
        };
      }
    }

    return this.selectNextNode(strategy);
  }

  private getNodeRemaining(node: Node): number {
    let dailyLimit = node.maxPerDay || 10000;
    if (node.warmupEnabled) {
      const warmupStep = this.calculateWarmupDay(node);
      dailyLimit = getWarmupDailyLimit(warmupStep);
    }
    return Math.max(0, dailyLimit - (node.sentToday || 0));
  }

  async getPoolStats(): Promise<IpPoolStats> {
    const vpsNodes = await this.getVpsNodes();
    
    let totalDailyCapacity = 0;
    let usedToday = 0;
    
    const nodeStats = vpsNodes.map(node => {
      const warmupStep = node.warmupEnabled ? this.calculateWarmupDay(node) : 11;
      const dailyLimit = node.warmupEnabled ? getWarmupDailyLimit(warmupStep) : (node.maxPerDay || 10000);
      const sentToday = node.sentToday || 0;
      const remaining = Math.max(0, dailyLimit - sentToday);
      
      totalDailyCapacity += dailyLimit;
      usedToday += sentToday;
      
      return {
        nodeId: node.id,
        name: node.name,
        ip: node.host || "unknown",
        warmupDay: warmupStep,
        dailyLimit,
        sentToday,
        remaining,
        status: node.status,
        healthScore: this.getHealthScore(node.id),
      };
    });
    
    return {
      poolSize: vpsNodes.length,
      totalDailyCapacity,
      usedToday,
      remainingToday: totalDailyCapacity - usedToday,
      nodeStats,
    };
  }

  async distributeEmails(count: number, strategy: "even" | "proportional" = "proportional"): Promise<Map<number, number>> {
    const available = await this.getAvailableNodes();
    const distribution = new Map<number, number>();
    
    if (available.length === 0) return distribution;

    if (strategy === "even") {
      const perNode = Math.floor(count / available.length);
      const remainder = count % available.length;
      
      available.forEach((node, index) => {
        const nodeRemaining = this.getNodeRemaining(node);
        const allocated = Math.min(perNode + (index < remainder ? 1 : 0), nodeRemaining);
        distribution.set(node.id, allocated);
      });
    } else {
      const totalRemaining = available.reduce((sum, n) => sum + this.getNodeRemaining(n), 0);
      let allocated = 0;
      
      for (const node of available) {
        const nodeRemaining = this.getNodeRemaining(node);
        const proportion = nodeRemaining / totalRemaining;
        const nodeAllocation = Math.min(Math.floor(count * proportion), nodeRemaining);
        distribution.set(node.id, nodeAllocation);
        allocated += nodeAllocation;
      }
      
      let remaining = count - allocated;
      for (const node of available) {
        if (remaining <= 0) break;
        const nodeRemaining = this.getNodeRemaining(node);
        const currentAlloc = distribution.get(node.id) || 0;
        const canAdd = nodeRemaining - currentAlloc;
        const toAdd = Math.min(remaining, canAdd);
        distribution.set(node.id, currentAlloc + toAdd);
        remaining -= toAdd;
      }
    }
    
    return distribution;
  }
}

export const ipPoolRotator = new IpPoolRotator();
