import { storage } from "../storage";
import { db } from "../db";
import { ipActions, ipReputationScores, events } from "@shared/schema";
import { eq, desc, and, gte, sql } from "drizzle-orm";
import type { Node } from "@shared/schema";

interface CircuitBreakerState {
  nodeId: number;
  state: "closed" | "open" | "half_open";
  tripReason: string | null;
  trippedAt: number | null;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  bounceRate: number;
  complaintRate: number;
  spamTrapHits: number;
  healthyStreak: number;
}

interface CircuitBreakerConfig {
  bounceRateTrip: number;
  bounceRateWarning: number;
  complaintRateTrip: number;
  spamTrapTrip: number;
  cooldownDurationMs: number;
  halfOpenTestVolume: number;
  halfOpenSuccessThreshold: number;
  evaluationWindowMs: number;
  minSampleSize: number;
}

interface BreakerEvent {
  timestamp: number;
  nodeId: number;
  event: "trip" | "cooldown_start" | "half_open" | "reset" | "warning";
  reason: string;
  metrics: { bounceRate: number; complaintRate: number; spamTrapHits: number };
}

const DEFAULT_CONFIG: CircuitBreakerConfig = {
  bounceRateTrip: 3,
  bounceRateWarning: 2,
  complaintRateTrip: 0.1,
  spamTrapTrip: 1,
  cooldownDurationMs: 24 * 60 * 60 * 1000,
  halfOpenTestVolume: 50,
  halfOpenSuccessThreshold: 95,
  evaluationWindowMs: 60 * 60 * 1000,
  minSampleSize: 20,
};

class CircuitBreaker {
  private states: Map<number, CircuitBreakerState> = new Map();
  private eventLog: BreakerEvent[] = [];
  private config: CircuitBreakerConfig = { ...DEFAULT_CONFIG };
  private readonly MAX_EVENT_LOG = 500;
  private autoEvalTimer: NodeJS.Timeout | null = null;

  getState(nodeId: number): CircuitBreakerState {
    if (!this.states.has(nodeId)) {
      this.states.set(nodeId, {
        nodeId,
        state: "closed",
        tripReason: null,
        trippedAt: null,
        cooldownUntil: null,
        consecutiveFailures: 0,
        bounceRate: 0,
        complaintRate: 0,
        spamTrapHits: 0,
        healthyStreak: 0,
      });
    }
    return this.states.get(nodeId)!;
  }

  isNodeAvailable(nodeId: number): boolean {
    const state = this.getState(nodeId);
    if (state.state === "closed") return true;
    if (state.state === "half_open") return true;

    if (state.state === "open" && state.cooldownUntil) {
      if (Date.now() >= state.cooldownUntil) {
        this.transitionToHalfOpen(nodeId);
        return true;
      }
    }
    return false;
  }

  isNodeTripped(nodeId: number): boolean {
    const state = this.getState(nodeId);
    return state.state === "open";
  }

  async evaluateNode(nodeId: number, metrics: {
    sent: number;
    bounced: number;
    complaints: number;
    spamTraps: number;
  }): Promise<{ tripped: boolean; reason?: string }> {
    const state = this.getState(nodeId);

    if (metrics.sent < this.config.minSampleSize) {
      return { tripped: false };
    }

    const bounceRate = (metrics.bounced / metrics.sent) * 100;
    const complaintRate = (metrics.complaints / metrics.sent) * 100;

    state.bounceRate = bounceRate;
    state.complaintRate = complaintRate;
    state.spamTrapHits = metrics.spamTraps;

    if (metrics.spamTraps >= this.config.spamTrapTrip) {
      return this.tripBreaker(nodeId, `Spam trap hit detected (${metrics.spamTraps} hits)`);
    }

    if (bounceRate >= this.config.bounceRateTrip) {
      return this.tripBreaker(nodeId, `Bounce rate ${bounceRate.toFixed(2)}% exceeds ${this.config.bounceRateTrip}% threshold`);
    }

    if (complaintRate >= this.config.complaintRateTrip) {
      return this.tripBreaker(nodeId, `Complaint rate ${complaintRate.toFixed(2)}% exceeds ${this.config.complaintRateTrip}% threshold`);
    }

    if (bounceRate >= this.config.bounceRateWarning) {
      this.logEvent(nodeId, "warning", `Bounce rate ${bounceRate.toFixed(2)}% approaching threshold`, { bounceRate, complaintRate, spamTrapHits: metrics.spamTraps });
    }

    if (state.state === "half_open") {
      state.healthyStreak++;
      if (state.healthyStreak >= 3) {
        return this.resetBreaker(nodeId);
      }
    } else {
      state.healthyStreak++;
    }

    return { tripped: false };
  }

  private async tripBreaker(nodeId: number, reason: string): Promise<{ tripped: boolean; reason: string }> {
    const state = this.getState(nodeId);
    const now = Date.now();

    state.state = "open";
    state.tripReason = reason;
    state.trippedAt = now;
    state.cooldownUntil = now + this.config.cooldownDurationMs;
    state.consecutiveFailures++;
    state.healthyStreak = 0;

    this.logEvent(nodeId, "trip", reason, {
      bounceRate: state.bounceRate,
      complaintRate: state.complaintRate,
      spamTrapHits: state.spamTrapHits,
    });

    try {
      await storage.updateNode(nodeId, { status: "paused" });

      const node = (await storage.getNodes()).find(n => n.id === nodeId);
      await db.insert(ipActions).values({
        nodeId,
        ipAddress: node?.host || "unknown",
        action: "circuit_breaker_trip",
        reason,
        automatedAction: true,
        result: "success",
        details: {
          bounceRate: state.bounceRate,
          complaintRate: state.complaintRate,
          spamTrapHits: state.spamTrapHits,
          cooldownUntil: new Date(state.cooldownUntil!).toISOString(),
        },
      });

      console.log(`[CircuitBreaker] TRIPPED: Node ${nodeId} — ${reason}. Cooldown until ${new Date(state.cooldownUntil!).toISOString()}`);
    } catch (err) {
      console.error(`[CircuitBreaker] Failed to pause node ${nodeId}:`, err);
    }

    return { tripped: true, reason };
  }

  private transitionToHalfOpen(nodeId: number): void {
    const state = this.getState(nodeId);
    state.state = "half_open";
    state.healthyStreak = 0;

    this.logEvent(nodeId, "half_open", "Cooldown expired, entering half-open state for testing", {
      bounceRate: state.bounceRate,
      complaintRate: state.complaintRate,
      spamTrapHits: state.spamTrapHits,
    });

    console.log(`[CircuitBreaker] HALF-OPEN: Node ${nodeId} — testing with limited traffic`);
  }

  private async resetBreaker(nodeId: number): Promise<{ tripped: boolean }> {
    const state = this.getState(nodeId);
    state.state = "closed";
    state.tripReason = null;
    state.trippedAt = null;
    state.cooldownUntil = null;
    state.consecutiveFailures = 0;
    state.healthyStreak = 0;

    this.logEvent(nodeId, "reset", "Circuit breaker reset — node healthy", {
      bounceRate: state.bounceRate,
      complaintRate: state.complaintRate,
      spamTrapHits: state.spamTrapHits,
    });

    try {
      await storage.updateNode(nodeId, { status: "active" });

      const node = (await storage.getNodes()).find(n => n.id === nodeId);
      await db.insert(ipActions).values({
        nodeId,
        ipAddress: node?.host || "unknown",
        action: "circuit_breaker_reset",
        reason: "Node passed half-open health checks, returning to active",
        automatedAction: true,
        result: "success",
        details: {
          bounceRate: state.bounceRate,
          complaintRate: state.complaintRate,
        },
      });

      console.log(`[CircuitBreaker] RESET: Node ${nodeId} — returned to active service`);
    } catch (err) {
      console.error(`[CircuitBreaker] Failed to reactivate node ${nodeId}:`, err);
    }

    return { tripped: false };
  }

  async recordBounce(nodeId: number, isBounce: boolean, isComplaint: boolean, isSpamTrap: boolean): Promise<void> {
    const state = this.getState(nodeId);
    if (isSpamTrap) {
      state.spamTrapHits++;
      await this.tripBreaker(nodeId, "Spam trap detected — immediate trip");
    }
  }

  getHealthyNodeIds(allNodeIds: number[]): number[] {
    return allNodeIds.filter(id => this.isNodeAvailable(id));
  }

  getTrippedNodes(): CircuitBreakerState[] {
    return Array.from(this.states.values()).filter(s => s.state === "open");
  }

  getHalfOpenNodes(): CircuitBreakerState[] {
    return Array.from(this.states.values()).filter(s => s.state === "half_open");
  }

  getAllStates(): CircuitBreakerState[] {
    return Array.from(this.states.values());
  }

  getEventLog(): BreakerEvent[] {
    return [...this.eventLog];
  }

  getConfig(): CircuitBreakerConfig {
    return { ...this.config };
  }

  updateConfig(updates: Partial<CircuitBreakerConfig>): void {
    this.config = { ...this.config, ...updates };
    console.log("[CircuitBreaker] Config updated:", this.config);
  }

  getRemainingCooldown(nodeId: number): number {
    const state = this.getState(nodeId);
    if (state.state !== "open" || !state.cooldownUntil) return 0;
    return Math.max(0, state.cooldownUntil - Date.now());
  }

  getStatus(): {
    totalNodes: number;
    closedNodes: number;
    openNodes: number;
    halfOpenNodes: number;
    totalTrips: number;
    recentEvents: BreakerEvent[];
  } {
    const allStates = Array.from(this.states.values());
    return {
      totalNodes: allStates.length,
      closedNodes: allStates.filter(s => s.state === "closed").length,
      openNodes: allStates.filter(s => s.state === "open").length,
      halfOpenNodes: allStates.filter(s => s.state === "half_open").length,
      totalTrips: this.eventLog.filter(e => e.event === "trip").length,
      recentEvents: this.eventLog.slice(-20),
    };
  }

  startAutoEvaluation(): void {
    if (this.autoEvalTimer) return;

    const AUTO_EVAL_INTERVAL = 5 * 60 * 1000;
    this.autoEvalTimer = setInterval(() => {
      this.runAutoEvaluation().catch(err =>
        console.error("[CircuitBreaker] Auto-evaluation failed:", err)
      );
    }, AUTO_EVAL_INTERVAL);

    setTimeout(() => {
      this.runAutoEvaluation().catch(err =>
        console.error("[CircuitBreaker] Initial auto-evaluation failed:", err)
      );
    }, 30000);

    console.log("[CircuitBreaker] Auto-evaluation started — running every 5 minutes");
  }

  stopAutoEvaluation(): void {
    if (this.autoEvalTimer) {
      clearInterval(this.autoEvalTimer);
      this.autoEvalTimer = null;
      console.log("[CircuitBreaker] Auto-evaluation stopped");
    }
  }

  private async runAutoEvaluation(): Promise<void> {
    try {
      const allNodes = await storage.getNodes();
      const activeNodes = allNodes.filter(n => n.status === "active" || n.status === "warmup");

      if (activeNodes.length === 0) return;

      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      let trippedCount = 0;
      let evaluatedCount = 0;

      for (const node of activeNodes) {
        try {
          const [sentResult, bouncedResult, complaintResult] = await Promise.all([
            db.select({ count: sql<number>`count(*)` })
              .from(events)
              .where(and(
                eq(events.nodeId, node.id),
                eq(events.eventType, "sent"),
                gte(events.timestamp, todayStart)
              )),
            db.select({ count: sql<number>`count(*)` })
              .from(events)
              .where(and(
                eq(events.nodeId, node.id),
                eq(events.eventType, "bounced"),
                gte(events.timestamp, todayStart)
              )),
            db.select({ count: sql<number>`count(*)` })
              .from(events)
              .where(and(
                eq(events.nodeId, node.id),
                eq(events.eventType, "complained"),
                gte(events.timestamp, todayStart)
              )),
          ]);

          const sent = Number(sentResult[0]?.count) || 0;
          const bounced = Number(bouncedResult[0]?.count) || 0;
          const complaints = Number(complaintResult[0]?.count) || 0;

          const result = await this.evaluateNode(node.id, {
            sent: sent + bounced + complaints,
            bounced,
            complaints,
            spamTraps: 0,
          });

          evaluatedCount++;

          if (result.tripped) {
            trippedCount++;
            console.log(`[CircuitBreaker] Auto-eval TRIPPED node ${node.id} (${node.name}): ${result.reason}`);
          }
        } catch (err) {
          console.error(`[CircuitBreaker] Auto-eval error for node ${node.id}:`, err);
        }
      }

      console.log(`[CircuitBreaker] Auto-evaluation complete: ${evaluatedCount} nodes evaluated, ${trippedCount} tripped`);
    } catch (err) {
      console.error("[CircuitBreaker] Auto-evaluation error:", err);
    }
  }

  private logEvent(nodeId: number, event: BreakerEvent["event"], reason: string, metrics: BreakerEvent["metrics"]): void {
    this.eventLog.push({ timestamp: Date.now(), nodeId, event, reason, metrics });
    if (this.eventLog.length > this.MAX_EVENT_LOG) {
      this.eventLog = this.eventLog.slice(-this.MAX_EVENT_LOG);
    }
  }
}

export const circuitBreaker = new CircuitBreaker();
