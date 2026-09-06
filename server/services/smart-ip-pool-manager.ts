import { storage } from "../storage";
import { db } from "../db";
import { ipActions, ipReputationScores, automationRules } from "@shared/schema";
import { eq, desc, and, sql } from "drizzle-orm";
import type { Node, AutomationRule } from "@shared/schema";

type IpLifecycleState = "warming" | "active" | "draining" | "paused" | "cooloff" | "retired";

interface PoolStatus {
  total: number;
  warming: number;
  active: number;
  draining: number;
  paused: number;
  cooloff: number;
  retired: number;
  reserveReady: number;
  capacityUtilization: number;
}

interface IpStateTransition {
  nodeId: number;
  from: IpLifecycleState;
  to: IpLifecycleState;
  reason: string;
  automated: boolean;
}

const RESERVE_POOL_MIN = 2;
const WARMUP_PROMOTE_STEP = 8;
const COOLOFF_HOURS = 24;
const RECOVERY_WARMUP_STEP_RESET = 3;

class SmartIpPoolManager {
  private stateTransitionLog: IpStateTransition[] = [];
  private lastPoolCheck = 0;
  private cachedPoolStatus: PoolStatus | null = null;

  getNodeLifecycleState(node: Node): IpLifecycleState {
    if (node.status === "warmup") return "warming";
    if (node.status === "active") return "active";
    if (node.status === "draining") return "draining";
    if (node.status === "paused") {
      if (node.cooloffUntil && new Date(node.cooloffUntil) > new Date()) return "cooloff";
      return "paused";
    }
    if (node.status === "offline") return "retired";
    return "paused";
  }

  async getPoolStatus(): Promise<PoolStatus> {
    const now = Date.now();
    if (this.cachedPoolStatus && now - this.lastPoolCheck < 30000) {
      return this.cachedPoolStatus;
    }

    const nodes = await storage.getNodes();
    const smtpNodes = nodes.filter(n => n.type === "smtp");

    let warming = 0, active = 0, draining = 0, paused = 0, cooloff = 0, retired = 0, reserveReady = 0;

    for (const node of smtpNodes) {
      const state = this.getNodeLifecycleState(node);
      switch (state) {
        case "warming": {
          warming++;
          const warmupStep = node.warmupDay || 0;
          if (warmupStep >= WARMUP_PROMOTE_STEP) reserveReady++;
          break;
        }
        case "active": active++; break;
        case "draining": draining++; break;
        case "paused": paused++; break;
        case "cooloff": cooloff++; break;
        case "retired": retired++; break;
      }
    }

    const totalCapacity = smtpNodes.filter(n => n.status === "active").reduce((s, n) => s + (n.maxPerDay || 0), 0);
    const totalSent = smtpNodes.filter(n => n.status === "active").reduce((s, n) => s + (n.sentToday || 0), 0);

    const status: PoolStatus = {
      total: smtpNodes.length,
      warming, active, draining, paused, cooloff, retired, reserveReady,
      capacityUtilization: totalCapacity > 0 ? Math.round((totalSent / totalCapacity) * 100) : 0,
    };

    this.cachedPoolStatus = status;
    this.lastPoolCheck = now;
    return status;
  }

  async autoPromoteWarmedIps(): Promise<IpStateTransition[]> {
    const transitions: IpStateTransition[] = [];
    const nodes = await storage.getNodes();
    const smtpNodes = nodes.filter(n => n.type === "smtp" && n.status === "warmup");

    for (const node of smtpNodes) {
      const warmupStep = node.warmupDay || 0;
      const totalSent = node.warmupTotalSent || 0;

      if (warmupStep >= WARMUP_PROMOTE_STEP && totalSent > 10000) {
        const repScores = await db.select().from(ipReputationScores)
          .where(eq(ipReputationScores.nodeId, node.id))
          .orderBy(desc(ipReputationScores.lastEvaluatedAt))
          .limit(1);
        const score = repScores.length > 0 ? repScores[0].overallScore : 50;

        if (score >= 70) {
          await storage.updateNode(node.id, {
            status: "active",
            warmupEnabled: false,
          }, { actor: "system:smart-ip-pool-manager" });

          await db.insert(ipActions).values({
            nodeId: node.id,
            ipAddress: node.host,
            action: "auto_promote",
            reason: `Warmup complete (step ${warmupStep}, ${totalSent} total sent, score ${score}/100)`,
            automatedAction: true,
            result: "success",
            details: { warmupStep, totalSent, reputationScore: score },
          });

          transitions.push({
            nodeId: node.id,
            from: "warming",
            to: "active",
            reason: `Warmup complete - step ${warmupStep}, score ${score}`,
            automated: true,
          });

          console.log(`[SmartPool] AUTO-PROMOTED: Node ${node.id} (${node.name}) from warmup to active`);
        }
      }
    }

    return transitions;
  }

  async autoRecoverCooloffIps(): Promise<IpStateTransition[]> {
    const transitions: IpStateTransition[] = [];
    const nodes = await storage.getNodes();
    const cooloffNodes = nodes.filter(n =>
      n.type === "smtp" &&
      n.status === "paused" &&
      n.cooloffUntil &&
      new Date(n.cooloffUntil) <= new Date()
    );

    for (const node of cooloffNodes) {
      const repScores = await db.select().from(ipReputationScores)
        .where(eq(ipReputationScores.nodeId, node.id)).limit(1);
      const score = repScores.length > 0 ? repScores[0].overallScore : 50;

      if (score >= 40) {
        await storage.updateNode(node.id, {
          status: "warmup",
          warmupEnabled: true,
          warmupDay: RECOVERY_WARMUP_STEP_RESET,
          cooloffUntil: null,
        }, { actor: "system:smart-ip-pool-manager" });

        await db.insert(ipActions).values({
          nodeId: node.id,
          ipAddress: node.host,
          action: "auto_recover",
          reason: `Cooloff expired, re-entering warmup at step ${RECOVERY_WARMUP_STEP_RESET} (score: ${score})`,
          automatedAction: true,
          result: "success",
          details: { reputationScore: score, recoveryWarmupStep: RECOVERY_WARMUP_STEP_RESET },
        });

        transitions.push({
          nodeId: node.id,
          from: "cooloff",
          to: "warming",
          reason: `Cooloff expired - re-warmup from step ${RECOVERY_WARMUP_STEP_RESET}`,
          automated: true,
        });

        console.log(`[SmartPool] AUTO-RECOVERED: Node ${node.id} (${node.name}) re-entering warmup`);
      } else {
        const extendedCooloff = new Date(Date.now() + COOLOFF_HOURS * 60 * 60 * 1000);
        await storage.updateNode(node.id, {
          cooloffUntil: extendedCooloff,
        });

        console.log(`[SmartPool] EXTENDED COOLOFF: Node ${node.id} (${node.name}) - score ${score} still too low`);
      }
    }

    return transitions;
  }

  async autoDrainByReputation(nodeId: number, score: number, reason: string): Promise<IpStateTransition | null> {
    const node = await storage.getNode(nodeId);
    if (!node || node.status === "paused" || node.status === "offline") return null;

    const cooloffUntil = new Date(Date.now() + COOLOFF_HOURS * 60 * 60 * 1000);

    await storage.updateNode(nodeId, {
      status: "paused",
      cooloffUntil: cooloffUntil,
    }, { actor: "system:smart-ip-pool-manager" });

    await db.insert(ipActions).values({
      nodeId,
      ipAddress: node.host,
      action: "auto_drain",
      reason,
      previousScore: score,
      automatedAction: true,
      result: "success",
      details: { cooloffUntil: cooloffUntil.toISOString() },
    });

    const transition: IpStateTransition = {
      nodeId,
      from: this.getNodeLifecycleState(node),
      to: "cooloff",
      reason,
      automated: true,
    };
    this.stateTransitionLog.push(transition);

    console.log(`[SmartPool] AUTO-DRAINED: Node ${nodeId} (${node.name}) - ${reason} - cooloff until ${cooloffUntil.toISOString()}`);
    return transition;
  }

  async checkReservePoolHealth(): Promise<{
    adequate: boolean;
    activeCount: number;
    warmingCount: number;
    reserveReadyCount: number;
    recommendation: string | null;
  }> {
    const pool = await this.getPoolStatus();

    const adequate = pool.active >= 3 && (pool.warming + pool.reserveReady) >= RESERVE_POOL_MIN;

    let recommendation: string | null = null;
    if (pool.active < 3) {
      recommendation = `Only ${pool.active} active IPs - minimum 3 needed for rotation. Add new IPs immediately.`;
    } else if (pool.warming === 0 && pool.reserveReady === 0) {
      recommendation = "No reserve IPs warming up. Add 2-3 new IPs to start warmup as reserves.";
    } else if (pool.reserveReady === 0 && pool.warming < RESERVE_POOL_MIN) {
      recommendation = `Only ${pool.warming} IP(s) warming up, none ready. Consider adding more reserve IPs.`;
    }

    return {
      adequate,
      activeCount: pool.active,
      warmingCount: pool.warming,
      reserveReadyCount: pool.reserveReady,
      recommendation,
    };
  }

  async runPoolLifecycleCheck(): Promise<{
    promotions: IpStateTransition[];
    recoveries: IpStateTransition[];
    reserveHealth: any;
  }> {
    console.log("[SmartPool] Running pool lifecycle check...");

    const promotions = await this.autoPromoteWarmedIps();
    const recoveries = await this.autoRecoverCooloffIps();
    const reserveHealth = await this.checkReservePoolHealth();

    if (reserveHealth.recommendation) {
      console.log(`[SmartPool] RESERVE ALERT: ${reserveHealth.recommendation}`);
    }

    console.log(`[SmartPool] Lifecycle check complete: ${promotions.length} promotions, ${recoveries.length} recoveries`);
    return { promotions, recoveries, reserveHealth };
  }

  getTransitionLog(): IpStateTransition[] {
    return this.stateTransitionLog.slice(-100);
  }

  async getAutomationRules(): Promise<AutomationRule[]> {
    return db.select().from(automationRules).orderBy(automationRules.id);
  }

  async updateAutomationRule(id: number, data: Partial<AutomationRule>): Promise<void> {
    await db.update(automationRules).set(data).where(eq(automationRules.id, id));
  }

  async evaluateAutomationRules(nodeId: number, metrics: {
    reputationScore: number;
    bounceRate: number;
    blacklistCount: number;
    warmupStep: number;
    connectionErrors: number;
  }): Promise<{ triggered: string[]; actions: string[] }> {
    const rules = await this.getAutomationRules();
    const triggered: string[] = [];
    const actions: string[] = [];

    for (const rule of rules) {
      if (!rule.enabled) continue;

      if (rule.lastTriggeredAt) {
        const cooldownMs = (rule.cooldownMinutes || 60) * 60 * 1000;
        if (Date.now() - new Date(rule.lastTriggeredAt).getTime() < cooldownMs) continue;
      }

      const conditions = rule.conditions as { metric: string; operator: string; threshold: number }[];
      const allMet = conditions.every(c => {
        const value = (metrics as any)[c.metric === "reputation_score" ? "reputationScore" :
          c.metric === "bounce_rate" ? "bounceRate" :
          c.metric === "blacklist_count" ? "blacklistCount" :
          c.metric === "warmup_step" ? "warmupStep" :
          c.metric === "connection_errors" ? "connectionErrors" : c.metric];

        if (value === undefined) return false;

        switch (c.operator) {
          case "lt": return value < c.threshold;
          case "lte": return value <= c.threshold;
          case "gt": return value > c.threshold;
          case "gte": return value >= c.threshold;
          case "eq": return value === c.threshold;
          default: return false;
        }
      });

      if (allMet && conditions.length > 0) {
        triggered.push(rule.name);
        const ruleActions = rule.actions as { type: string; params: Record<string, any> }[];
        for (const action of ruleActions) {
          actions.push(`${action.type}: ${JSON.stringify(action.params)}`);

          if (action.type === "pause_node") {
            const cooloffHours = action.params.cooloff_hours || COOLOFF_HOURS;
            await this.autoDrainByReputation(nodeId, metrics.reputationScore,
              action.params.reason || `Automation rule: ${rule.name}`);
          }
        }

        await db.update(automationRules).set({
          lastTriggeredAt: new Date(),
          triggerCount: (rule.triggerCount || 0) + 1,
        }).where(eq(automationRules.id, rule.id));
      }
    }

    return { triggered, actions };
  }
}

export const smartIpPoolManager = new SmartIpPoolManager();
