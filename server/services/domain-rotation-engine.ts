import { storage } from "../storage";
import { db } from "../db";
import { domainHealthEvents } from "@shared/schema";
import { eq, desc, and, sql } from "drizzle-orm";
import type { SendingDomain } from "@shared/schema";
import dns from "dns";
import { promisify } from "util";

const resolveTxt = promisify(dns.resolveTxt);

interface DomainHealthState {
  domainId: number;
  domain: string;
  healthy: boolean;
  consecutiveFailures: number;
  lastCheckAt: number;
  spf: boolean;
  dkim: boolean;
  dmarc: boolean;
  warmupReady: boolean;
  rotationWeight: number;
  autoPaused: boolean;
}

interface RotationSelection {
  domain: SendingDomain;
  weight: number;
  reason: string;
}

class DomainRotationEngine {
  private healthStates: Map<number, DomainHealthState> = new Map();
  private rotationIndex = 0;
  private lastRotationCheck = 0;
  private initialized = false;

  // Lightweight in-memory hooks used by the lifecycle manager after each
  // DNS audit cycle. They update the rolling failure counter the rotation
  // logic already consults; any persistence happens via domainHealthEvents
  // rows the caller writes separately.
  recordSuccess(domainId: number): void {
    const existing = this.healthStates.get(domainId);
    if (existing) {
      existing.consecutiveFailures = 0;
      existing.healthy = true;
      existing.lastCheckAt = Date.now();
    }
  }

  recordFailure(domainId: number, _reason?: string): void {
    const existing = this.healthStates.get(domainId);
    if (existing) {
      existing.consecutiveFailures += 1;
      existing.healthy = false;
      existing.lastCheckAt = Date.now();
    }
  }

  private async loadPersistedFailures(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const recentEvents = await db.select()
        .from(domainHealthEvents)
        .orderBy(desc(domainHealthEvents.createdAt))
        .limit(200);

      const domainFailures = new Map<number, number>();
      const domainSeen = new Set<number>();
      for (const event of recentEvents) {
        if (event.domainId == null) continue;
        const did = event.domainId;
        if (domainSeen.has(did)) continue;
        if (event.eventType === "dns_failure") {
          domainFailures.set(did, (domainFailures.get(did) || 0) + 1);
        } else if (event.eventType === "dns_healthy") {
          domainSeen.add(did);
        }
      }
      for (const [domainId, failures] of domainFailures) {
        if (!domainSeen.has(domainId)) {
          const existing = this.healthStates.get(domainId);
          if (existing) {
            existing.consecutiveFailures = failures;
          } else {
            this.healthStates.set(domainId, {
              domainId,
              domain: `domain-${domainId}`,
              healthy: false,
              consecutiveFailures: failures,
              lastCheckAt: 0,
              spf: false, dkim: false, dmarc: false,
              warmupReady: false,
              rotationWeight: 0,
              autoPaused: failures >= 3,
            });
          }
        }
      }
      console.log("[DomainRotation] Loaded persisted failure states for", domainFailures.size, "domains");
    } catch (err) {
      console.error("[DomainRotation] Failed to load persisted failures:", err);
    }
  }

  async checkDomainHealth(domain: SendingDomain): Promise<DomainHealthState> {
    await this.loadPersistedFailures();
    const existing = this.healthStates.get(domain.id);
    const now = Date.now();

    if (existing && now - existing.lastCheckAt < 300000) {
      return existing;
    }

    let spf = false, dkim = false, dmarc = false;
    let healthy = false;

    try {
      const txtRecords = await resolveTxt(domain.domain);
      const flatRecords = txtRecords.map(r => r.join(""));
      spf = flatRecords.some(r => r.startsWith("v=spf1"));

      try {
        const selector = domain.dkimSelector || "mail";
        const dkimRecords = await resolveTxt(`${selector}._domainkey.${domain.domain}`);
        dkim = dkimRecords.length > 0;
      } catch (e) { console.warn(`[domain-rotation] dkim_lookup_failed domain=${domain.domain}: ${e instanceof Error ? e.message : e}`); }

      try {
        const dmarcRecords = await resolveTxt(`_dmarc.${domain.domain}`);
        const dmarcFlat = dmarcRecords.map(r => r.join(""));
        dmarc = dmarcFlat.some(r => r.startsWith("v=DMARC1"));
      } catch (e) { console.warn(`[domain-rotation] dmarc_lookup_failed domain=${domain.domain}: ${e instanceof Error ? e.message : e}`); }

      healthy = spf && dkim;
    } catch (e) {
      console.warn(`[domain-rotation] dns_health_check_failed domain=${domain.domain}: ${e instanceof Error ? e.message : e}`);
      healthy = false;
    }

    const consecutiveFailures = healthy ? 0 : (existing?.consecutiveFailures || 0) + 1;

    if (!healthy && consecutiveFailures > (existing?.consecutiveFailures || 0)) {
      try {
        await db.insert(domainHealthEvents).values({
          domainId: domain.id,
          eventType: "dns_failure",
          details: { spf, dkim, dmarc, domain: domain.domain },
        });
      } catch (e) { console.warn(`[domain-rotation] dns_failure_event_insert_failed domain=${domain.domain}: ${e instanceof Error ? e.message : e}`); }
    } else if (healthy && existing && !existing.healthy) {
      try {
        await db.insert(domainHealthEvents).values({
          domainId: domain.id,
          eventType: "dns_healthy",
          details: { spf, dkim, dmarc, domain: domain.domain },
        });
      } catch (e) { console.warn(`[domain-rotation] dns_healthy_event_insert_failed domain=${domain.domain}: ${e instanceof Error ? e.message : e}`); }
    }

    const warmupReady = domain.warmupStatus === "ready" || domain.warmupStatus === "warming";
    const sentPct = domain.softDailyLimit ? (domain.sentToday || 0) / domain.softDailyLimit : 0;
    const capacityWeight = Math.max(0, 100 - Math.round(sentPct * 100));

    let rotationWeight = 100;
    if (!healthy) rotationWeight = 0;
    if (!warmupReady) rotationWeight = 0;
    if (sentPct >= 0.95) rotationWeight = 5;
    else rotationWeight = Math.max(10, capacityWeight);

    const state: DomainHealthState = {
      domainId: domain.id,
      domain: domain.domain,
      healthy,
      consecutiveFailures,
      lastCheckAt: now,
      spf, dkim, dmarc,
      warmupReady,
      rotationWeight,
      autoPaused: false,
    };

    this.healthStates.set(domain.id, state);
    return state;
  }

  async getRotationCandidate(excludeDomainIds?: number[]): Promise<RotationSelection | null> {
    const domains = await storage.getDomains();
    const activeDomains = domains.filter(d =>
      (d.warmupStatus === "warming" || d.warmupStatus === "ready") &&
      (!excludeDomainIds || !excludeDomainIds.includes(d.id))
    );

    if (activeDomains.length === 0) return null;

    const healthStates: { domain: SendingDomain; state: DomainHealthState }[] = [];
    for (const domain of activeDomains) {
      const state = await this.checkDomainHealth(domain);
      if (state.rotationWeight > 0) {
        healthStates.push({ domain, state });
      }
    }

    if (healthStates.length === 0) return null;

    const totalWeight = healthStates.reduce((s, h) => s + h.state.rotationWeight, 0);
    let random = Math.random() * totalWeight;

    for (const { domain, state } of healthStates) {
      random -= state.rotationWeight;
      if (random <= 0) {
        return { domain, weight: state.rotationWeight, reason: `Weighted rotation (w=${state.rotationWeight})` };
      }
    }

    const fallback = healthStates[this.rotationIndex % healthStates.length];
    this.rotationIndex++;
    return { domain: fallback.domain, weight: fallback.state.rotationWeight, reason: "Round-robin fallback" };
  }

  async autoPauseUnhealthyDomains(): Promise<{
    paused: { domainId: number; domain: string; reason: string }[];
    resumed: { domainId: number; domain: string }[];
  }> {
    const domains = await storage.getDomains();
    const paused: { domainId: number; domain: string; reason: string }[] = [];
    const resumed: { domainId: number; domain: string }[] = [];

    for (const domain of domains) {
      const state = await this.checkDomainHealth(domain);

      if (state.consecutiveFailures >= 3 && domain.warmupStatus !== "paused" && domain.warmupStatus !== "not_started") {
        await storage.updateDomain(domain.id, { warmupStatus: "paused" });

        await db.insert(domainHealthEvents).values({
          domainId: domain.id,
          eventType: "auto_pause",
          previousStatus: domain.warmupStatus,
          newStatus: "paused",
          healthScore: state.healthy ? 100 : 0,
          details: { consecutiveFailures: state.consecutiveFailures, spf: state.spf, dkim: state.dkim, dmarc: state.dmarc },
          automatedAction: true,
        });

        paused.push({
          domainId: domain.id,
          domain: domain.domain,
          reason: `${state.consecutiveFailures} consecutive DNS failures (SPF: ${state.spf}, DKIM: ${state.dkim}, DMARC: ${state.dmarc})`,
        });

        console.log(`[DomainRotation] AUTO-PAUSED: ${domain.domain} - ${state.consecutiveFailures} consecutive failures`);
      }

      if (domain.warmupStatus === "paused" && state.healthy && state.consecutiveFailures === 0) {
        await storage.updateDomain(domain.id, { warmupStatus: "warming" });

        await db.insert(domainHealthEvents).values({
          domainId: domain.id,
          eventType: "auto_resume",
          previousStatus: "paused",
          newStatus: "warming",
          healthScore: 100,
          details: { spf: state.spf, dkim: state.dkim, dmarc: state.dmarc },
          automatedAction: true,
        });

        resumed.push({ domainId: domain.id, domain: domain.domain });
        console.log(`[DomainRotation] AUTO-RESUMED: ${domain.domain} - DNS health restored`);
      }
    }

    return { paused, resumed };
  }

  async getDomainRotationStatus(): Promise<{
    domains: DomainHealthState[];
    activeDomains: number;
    pausedDomains: number;
    totalWeight: number;
  }> {
    const domains = await storage.getDomains();
    const states: DomainHealthState[] = [];

    for (const domain of domains) {
      const state = await this.checkDomainHealth(domain);
      states.push(state);
    }

    const activeDomains = states.filter(s => s.rotationWeight > 0).length;
    const pausedDomains = states.filter(s => s.rotationWeight === 0).length;
    const totalWeight = states.reduce((s, st) => s + st.rotationWeight, 0);

    return { domains: states, activeDomains, pausedDomains, totalWeight };
  }

  async getDomainHealthHistory(domainId: number, limit: number = 20): Promise<any[]> {
    return db.select().from(domainHealthEvents)
      .where(eq(domainHealthEvents.domainId, domainId))
      .orderBy(desc(domainHealthEvents.createdAt))
      .limit(limit);
  }

  getHealthState(domainId: number): DomainHealthState | undefined {
    return this.healthStates.get(domainId);
  }
}

export const domainRotationEngine = new DomainRotationEngine();
