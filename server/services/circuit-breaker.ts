import { storage } from "../storage";
import { db } from "../db";
import { ipActions, ipReputationScores, events, auditLog } from "@shared/schema";
import { eq, desc, and, gte, lte, inArray, sql } from "drizzle-orm";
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
  cooldownDurationMs: 4 * 60 * 60 * 1000,
  halfOpenTestVolume: 50,
  halfOpenSuccessThreshold: 95,
  evaluationWindowMs: 2 * 60 * 60 * 1000,
  minSampleSize: 50,
};

const WARMUP_NODE_OVERRIDES = {
  bounceRateTrip: 8,
  bounceRateWarning: 5,
  cooldownDurationMs: 2 * 60 * 60 * 1000,
  minSampleSize: 100,
};

const reactivationTimestamps: Map<number, number> = new Map();
const REACTIVATION_GRACE_PERIOD_MS = 15 * 60 * 1000;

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

  markNodeReactivated(nodeId: number): void {
    reactivationTimestamps.set(nodeId, Date.now());
    const state = this.getState(nodeId);
    state.state = "closed";
    state.tripReason = null;
    state.trippedAt = null;
    state.cooldownUntil = null;
    state.consecutiveFailures = 0;
    state.healthyStreak = 0;
    console.log(`[CircuitBreaker] Node ${nodeId} marked as reactivated — grace period active for ${REACTIVATION_GRACE_PERIOD_MS / 60000} minutes`);
  }

  private isInGracePeriod(nodeId: number): boolean {
    const reactivatedAt = reactivationTimestamps.get(nodeId);
    if (!reactivatedAt) return false;
    if (Date.now() - reactivatedAt < REACTIVATION_GRACE_PERIOD_MS) return true;
    reactivationTimestamps.delete(nodeId);
    return false;
  }

  async evaluateNode(nodeId: number, metrics: {
    sent: number;
    bounced: number;
    complaints: number;
    spamTraps: number;
  }, isWarmupNode: boolean = false): Promise<{ tripped: boolean; reason?: string }> {
    const state = this.getState(nodeId);

    if (this.isInGracePeriod(nodeId)) {
      return { tripped: false };
    }

    const effectiveMinSample = isWarmupNode ? WARMUP_NODE_OVERRIDES.minSampleSize : this.config.minSampleSize;
    if (metrics.sent < effectiveMinSample) {
      return { tripped: false };
    }

    const bounceRate = (metrics.bounced / metrics.sent) * 100;
    const complaintRate = (metrics.complaints / metrics.sent) * 100;

    state.bounceRate = bounceRate;
    state.complaintRate = complaintRate;
    state.spamTrapHits = metrics.spamTraps;

    if (metrics.spamTraps >= this.config.spamTrapTrip) {
      return this.tripBreaker(nodeId, `Spam trap hit detected (${metrics.spamTraps} hits)`, isWarmupNode);
    }

    const effectiveBounceTrip = isWarmupNode ? WARMUP_NODE_OVERRIDES.bounceRateTrip : this.config.bounceRateTrip;
    const effectiveBounceWarning = isWarmupNode ? WARMUP_NODE_OVERRIDES.bounceRateWarning : this.config.bounceRateWarning;

    if (bounceRate >= effectiveBounceTrip) {
      return this.tripBreaker(nodeId, `Bounce rate ${bounceRate.toFixed(2)}% exceeds ${effectiveBounceTrip}% threshold${isWarmupNode ? ' (warmup)' : ''}`, isWarmupNode);
    }

    if (complaintRate >= this.config.complaintRateTrip) {
      return this.tripBreaker(nodeId, `Complaint rate ${complaintRate.toFixed(2)}% exceeds ${this.config.complaintRateTrip}% threshold`, isWarmupNode);
    }

    if (bounceRate >= effectiveBounceWarning) {
      this.logEvent(nodeId, "warning", `Bounce rate ${bounceRate.toFixed(2)}% approaching ${effectiveBounceTrip}% threshold${isWarmupNode ? ' (warmup)' : ''}`, { bounceRate, complaintRate, spamTrapHits: metrics.spamTraps });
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

  private async tripBreaker(nodeId: number, reason: string, isWarmupNode: boolean = false): Promise<{ tripped: boolean; reason: string }> {
    const state = this.getState(nodeId);
    const now = Date.now();
    const cooldownMs = isWarmupNode ? WARMUP_NODE_OVERRIDES.cooldownDurationMs : this.config.cooldownDurationMs;

    state.state = "open";
    state.tripReason = reason;
    state.trippedAt = now;
    state.cooldownUntil = now + cooldownMs;
    state.consecutiveFailures++;
    state.healthyStreak = 0;

    this.logEvent(nodeId, "trip", reason, {
      bounceRate: state.bounceRate,
      complaintRate: state.complaintRate,
      spamTrapHits: state.spamTrapHits,
    });

    try {
      await storage.updateNode(nodeId, { status: "paused" }, { actor: "system:circuit-breaker" });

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
      await storage.updateNode(nodeId, { status: "active" }, { actor: "system:circuit-breaker" });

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

  /**
   * Audit (May 2026): the historical signature accepted `isBounce` and
   * `isComplaint` flags but only ever acted on `isSpamTrap`. The other two
   * were silently dropped, which made the API contract misleading — a
   * future caller wiring up bounce-rate-driven trips would assume their
   * boolean was being honoured. Rate-driven trips happen out-of-band in
   * `evaluateNode()`, so this method only needs the spam-trap signal.
   *
   * Tightening the signature to one boolean removes the footgun; there are
   * currently zero in-tree callers of `circuitBreaker.recordBounce`
   * (bounce signals flow through `bounceClassifier.recordBounce` and
   * `coldStartBaseline.recordBounce`, which are different objects).
   */
  async recordBounce(nodeId: number, isSpamTrap: boolean): Promise<void> {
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

  /**
   * Latch fix (2026-06): a node paused BY THE BREAKER stays `paused` in the DB,
   * and `runAutoEvaluation` only ever looks at active/warmup nodes — so the
   * paused node receives zero traffic, can never accumulate a healthy streak,
   * and therefore can NEVER auto-reset. The half-open machinery below is dead
   * code for a fully-paused node. Result observed in prod: SES + Mailgun sat
   * `paused` for ~2 weeks after a single reputation trip until a human resumed
   * them (and a manual resume re-tripped within 24h because nothing reduced
   * their exposure).
   *
   * This sweep re-arms recovery: once a breaker trip's cooldown has elapsed it
   * returns the node to service in HALF-OPEN (not full-trust) so the very next
   * eval window gates it — 3 healthy windows fully reset it, a single breach
   * re-trips it. It reconstructs trip state from the DB (audit_log +
   * ip_actions) so it survives PM2 restarts that wipe the in-memory state map.
   *
   * Safety — it must NEVER resume a node a human deliberately paused. The
   * breaker writes BOTH an `audit_log` `node_status_paused` row AND a
   * correlated `ip_actions` `circuit_breaker_trip` row at the same instant; a
   * manual pause writes only the audit row. We therefore recover ONLY when the
   * latest status change is a pause that has a matching breaker trip beside it.
   *
   * Gated behind OVH_BREAKER_AUTO_RECOVERY (default off) so ops can enable it
   * in the same deploy that constrains the API nodes' exposure (engaged
   * comparison share), avoiding a recover→re-trip flap on cold mail.
   */
  private async recoverElapsedBreakerPauses(): Promise<void> {
    if (process.env.OVH_BREAKER_AUTO_RECOVERY !== "true") return;
    try {
      const allNodes = await storage.getNodes();
      const pausedNodes = allNodes.filter(n => n.status === "paused");
      if (pausedNodes.length === 0) return;

      for (const node of pausedNodes) {
        try {
          const [lastStatus] = await db
            .select()
            .from(auditLog)
            .where(and(
              eq(auditLog.objectType, "node"),
              eq(auditLog.objectId, node.id),
              inArray(auditLog.action, ["node_status_paused", "node_status_active"]),
            ))
            .orderBy(desc(auditLog.createdAt))
            .limit(1);

          // If the most recent status change wasn't a pause (or there's no
          // audit row at all), don't touch it — we can't prove the breaker
          // owns this pause.
          if (!lastStatus || lastStatus.action !== "node_status_paused") continue;

          // Audit 2026-07-11 (human-pause protection hardening): the ±60s
          // trip-correlation window below can misfire if a breaker trip lands
          // near a HUMAN pause (e.g. bounce webhooks trip the breaker seconds
          // after an operator paused the node for maintenance). The breaker
          // stamps its own pauses with actor "system:circuit-breaker" in the
          // audit row's ipAddress field (see storage.updateNode). Require that
          // stamp — a pause without it is human-owned and must NEVER be
          // auto-resumed.
          if (lastStatus.ipAddress !== "system:circuit-breaker") continue;

          const pausedAt = lastStatus.createdAt.getTime();
          const [trip] = await db
            .select()
            .from(ipActions)
            .where(and(
              eq(ipActions.nodeId, node.id),
              eq(ipActions.action, "circuit_breaker_trip"),
              gte(ipActions.createdAt, new Date(pausedAt - 5_000)),
              lte(ipActions.createdAt, new Date(pausedAt + 60_000)),
            ))
            .orderBy(desc(ipActions.createdAt))
            .limit(1);

          // No breaker trip beside the latest pause => human/maintenance pause.
          // Leave it alone.
          if (!trip) continue;

          const cooldownIso = (trip.details as Record<string, any> | null)?.cooldownUntil as string | undefined;
          const cooldownUntil = cooldownIso
            ? Date.parse(cooldownIso)
            : trip.createdAt.getTime() + this.config.cooldownDurationMs;
          if (Number.isFinite(cooldownUntil) && Date.now() < cooldownUntil) continue;

          const state = this.getState(node.id);
          state.state = "half_open";
          state.healthyStreak = 0;
          state.tripReason = null;
          state.trippedAt = null;
          state.cooldownUntil = null;

          await storage.updateNode(node.id, { status: "active" }, { actor: "system:circuit-breaker" });
          await db.insert(ipActions).values({
            nodeId: node.id,
            ipAddress: node.host || "unknown",
            action: "circuit_breaker_auto_probe",
            reason: `Cooldown elapsed since trip at ${trip.createdAt.toISOString()} — returning to half-open service`,
            automatedAction: true,
            result: "success",
            details: { recoveredFromTripId: trip.id, cooldownUntil: cooldownIso || null },
          });
          this.logEvent(node.id, "half_open", "Auto-recovery: cooldown elapsed, probing paused node back to service", {
            bounceRate: state.bounceRate,
            complaintRate: state.complaintRate,
            spamTrapHits: state.spamTrapHits,
          });
          console.log(`[CircuitBreaker] AUTO-PROBE: Node ${node.id} (${node.name}) — cooldown elapsed, returned to half-open service`);
        } catch (err) {
          console.error(`[CircuitBreaker] Auto-recovery error for node ${node.id}:`, err);
        }
      }
    } catch (err) {
      console.error("[CircuitBreaker] Auto-recovery sweep error:", err);
    }
  }

  private async runAutoEvaluation(): Promise<void> {
    try {
      await this.recoverElapsedBreakerPauses();

      const allNodes = await storage.getNodes();
      const activeNodes = allNodes.filter(n => n.status === "active" || n.status === "warmup");

      if (activeNodes.length === 0) return;

      const windowStart = new Date(Date.now() - this.config.evaluationWindowMs);

      let trippedCount = 0;
      let evaluatedCount = 0;

      for (const node of activeNodes) {
        try {
          if (this.isInGracePeriod(node.id)) {
            console.log(`[CircuitBreaker] Node ${node.id} (${node.name}) in grace period — skipping evaluation`);
            continue;
          }

          const isWarmup = !!node.warmupEnabled;

          const [sentResult, bouncedResult, complaintResult] = await Promise.all([
            db.select({ count: sql<number>`count(*)` })
              .from(events)
              .where(and(
                eq(events.nodeId, node.id),
                eq(events.eventType, "sent"),
                gte(events.timestamp, windowStart)
              )),
            db.select({ count: sql<number>`count(*)` })
              .from(events)
              .where(and(
                eq(events.nodeId, node.id),
                eq(events.eventType, "bounced"),
                gte(events.timestamp, windowStart)
              )),
            db.select({ count: sql<number>`count(*)` })
              .from(events)
              .where(and(
                eq(events.nodeId, node.id),
                eq(events.eventType, "complained"),
                gte(events.timestamp, windowStart)
              )),
          ]);

          const sent = Number(sentResult[0]?.count) || 0;
          const bounced = Number(bouncedResult[0]?.count) || 0;
          const complaints = Number(complaintResult[0]?.count) || 0;

          // IMPORTANT — denominator semantics (validated 2026-05-04, Wave B):
          //   In THIS codebase, `bounced` rows in the `events` table come from
          //   SYNCHRONOUS SMTP rejects in multi-node-processor.ts:1704 (the
          //   else-branch of `sendResult.success`). On the success branch the
          //   code writes `eventType: 'sent'` — so for any given message the
          //   events table contains EITHER a `sent` row OR a `bounced` row,
          //   never both. They are mutually exclusive populations.
          //
          //   Async bounce webhooks (SES/Mailgun/SendGrid) write to the
          //   `suppression` table only; they do NOT insert `events` rows of
          //   type 'bounced'/'complained'. There are currently zero callers
          //   that write `eventType: 'complained'`, so `complaints` is ~0.
          //
          //   Therefore the denominator for bounce rate = total SMTP attempts
          //   = sent + bounced + complaints (NOT just sent, which would
          //   over-state the rate by sent/(sent+bounced)). A previous Wave B
          //   "fix" changed this to `sent: sent` and was reverted after
          //   architect cross-validation flagged the regression.
          const total = sent + bounced + complaints;

          const result = await this.evaluateNode(node.id, {
            sent: total,
            bounced,
            complaints,
            spamTraps: 0,
          }, isWarmup);

          evaluatedCount++;

          if (result.tripped) {
            trippedCount++;
            console.log(`[CircuitBreaker] Auto-eval TRIPPED node ${node.id} (${node.name}): ${result.reason}`);
          } else if (total > 0) {
            const br = ((bounced / total) * 100).toFixed(2);
            console.log(`[CircuitBreaker] Node ${node.id} (${node.name}) OK: ${total} attempts (${sent} sent, ${bounced} bounced, ${br}%) in last ${this.config.evaluationWindowMs / 60000}min${isWarmup ? ' [warmup]' : ''}`);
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
