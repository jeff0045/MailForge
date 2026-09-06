import type { 
  Contact, 
  Campaign, 
  Node, 
  SendingDomain, 
  RoutingRule, 
  RoutingCondition, 
  RoutingAction,
  IpPool 
} from "@shared/schema";
import { getWarmupDailyLimit } from "@shared/schema";
import { storage } from "../storage";
import { circuitBreaker } from "./circuit-breaker";

const TIER_WEIGHTS = {
  established: 70,
  warmup: 30,
};

export interface RoutingContext {
  contact: Contact;
  campaign: Campaign;
  nodes: Node[];
  domains: SendingDomain[];
  pools: IpPool[];
  rules: RoutingRule[];
}

export interface RoutingDecision {
  node: Node;
  domain: SendingDomain;
  pool?: IpPool;
  score: number;
  reason: string;
  matchedRuleId?: number;
  fallbackAvailable: boolean;
}

interface CandidateScore {
  node: Node;
  domain: SendingDomain;
  pool?: IpPool;
  score: number;
  reasons: string[];
}

export class RoutingEngine {
  private roundRobinCounters: Map<string, number> = new Map();
  private failoverState: Map<number, { failedAt: Date; retryAfter: Date }> = new Map();
  private batchDomainMap: Map<number, { domainId: number; assignedAt: number; emailCount: number }> = new Map();
  private readonly BATCH_DOMAIN_CYCLE_SIZE = 500;

  async route(context: RoutingContext): Promise<RoutingDecision | null> {
    const { contact, campaign, nodes, domains, rules } = context;

    const activeNodes = nodes.filter(n => 
      (n.status === "active" || n.status === "warmup") && 
      !this.isInFailover(n.id) &&
      circuitBreaker.isNodeAvailable(n.id)
    );
    const activeDomains = domains.filter(d => 
      d.warmupStatus === "warming" || d.warmupStatus === "ready" || d.warmupStatus === "active"
    );

    if (activeNodes.length === 0 || activeDomains.length === 0) {
      return null;
    }

    const isSuppressed = await storage.getSuppression(contact.email);
    if (isSuppressed) {
      return null;
    }

    const enabledRules = rules
      .filter(r => r.isEnabled)
      .sort((a, b) => (b.priority || 0) - (a.priority || 0));

    for (const rule of enabledRules) {
      if (this.evaluateConditions(rule.conditions as RoutingCondition[], context)) {
        const decision = await this.applyRuleAction(
          rule.actions as RoutingAction,
          context,
          activeNodes,
          activeDomains,
          rule.id
        );
        if (decision) {
          // SAFETY RECHECK (audit 2026-06-22): a manual DB routing_rule must NOT
          // bypass deliverability guardrails. Even when a rule explicitly names a
          // node/domain, that target must still be within its hourly/daily
          // capacity — which encodes warmup caps AND the reputation soft-drain
          // throttle. If the rule's pick is over capacity, skip the rule and fall
          // through to the next rule, then to capacity-aware defaultRouting. We
          // never blast an over-limit or throttled IP just because a rule said to.
          if (!this.isDecisionWithinSafetyLimits(decision)) {
            console.warn(
              `[RoutingEngine] Rule ${rule.id} selected node ${decision.node.id}/domain ${decision.domain.id} ` +
              `that is over capacity — skipping rule, falling back to safe routing`
            );
            continue;
          }
          await this.recordRuleMatch(rule.id);
          return decision;
        }
      }
    }

    return this.defaultRouting(context, activeNodes, activeDomains);
  }

  private evaluateConditions(conditions: RoutingCondition[], context: RoutingContext): boolean {
    if (!conditions || conditions.length === 0) {
      return true;
    }

    const { contact, domains } = context;

    for (const condition of conditions) {
      if (!this.evaluateSingleCondition(condition, contact, domains)) {
        return false;
      }
    }

    return true;
  }

  private evaluateSingleCondition(
    condition: RoutingCondition, 
    contact: Contact,
    domains?: SendingDomain[]
  ): boolean {
    let fieldValue: string | number | undefined;

    switch (condition.field) {
      case "country":
        fieldValue = contact.country || undefined;
        break;
      case "domain":
        fieldValue = contact.email.split("@")[1];
        break;
      case "email":
        fieldValue = contact.email;
        break;
      case "engagement_score":
        if (domains && domains.length > 0) {
          const avgEngagement = domains.reduce((sum, d) => 
            sum + (parseFloat(String(d.engagementScore)) || 0), 0) / domains.length;
          fieldValue = avgEngagement;
        } else {
          fieldValue = 100;
        }
        break;
      case "metadata":
        fieldValue = JSON.stringify(contact.metadata);
        break;
      default:
        return false;
    }

    if (fieldValue === undefined) {
      return false;
    }

    const condValue = condition.value;

    switch (condition.operator) {
      case "equals":
        return String(fieldValue).toLowerCase() === String(condValue).toLowerCase();
      case "not_equals":
        return String(fieldValue).toLowerCase() !== String(condValue).toLowerCase();
      case "contains":
        return String(fieldValue).toLowerCase().includes(String(condValue).toLowerCase());
      case "starts_with":
        return String(fieldValue).toLowerCase().startsWith(String(condValue).toLowerCase());
      case "ends_with":
        return String(fieldValue).toLowerCase().endsWith(String(condValue).toLowerCase());
      case "greater_than":
        return Number(fieldValue) > Number(condValue);
      case "less_than":
        return Number(fieldValue) < Number(condValue);
      case "in":
        if (Array.isArray(condValue)) {
          return condValue.map(v => String(v).toLowerCase()).includes(String(fieldValue).toLowerCase());
        }
        return false;
      case "not_in":
        if (Array.isArray(condValue)) {
          return !condValue.map(v => String(v).toLowerCase()).includes(String(fieldValue).toLowerCase());
        }
        return true;
      default:
        return false;
    }
  }

  private async applyRuleAction(
    action: RoutingAction,
    context: RoutingContext,
    activeNodes: Node[],
    activeDomains: SendingDomain[],
    ruleId: number
  ): Promise<RoutingDecision | null> {
    const { pools } = context;

    switch (action.type) {
      case "use_node": {
        if (!action.nodeIds || action.nodeIds.length === 0) return null;
        const targetNodes = activeNodes.filter(n => action.nodeIds!.includes(n.id));
        if (targetNodes.length === 0) return null;
        const node = targetNodes[0];
        const domain = this.getBestDomainForNode(node, activeDomains);
        if (!domain) return null;
        return this.createDecision(node, domain, undefined, 100, `Rule matched: use_node`, ruleId, targetNodes.length > 1);
      }

      case "use_domain": {
        if (!action.domainIds || action.domainIds.length === 0) return null;
        const targetDomains = activeDomains.filter(d => action.domainIds!.includes(d.id));
        if (targetDomains.length === 0) return null;
        const domain = targetDomains[0];
        const node = this.getBestNodeForDomain(domain, activeNodes);
        if (!node) return null;
        return this.createDecision(node, domain, undefined, 100, `Rule matched: use_domain`, ruleId, targetDomains.length > 1);
      }

      case "use_provider": {
        if (!action.providerTypes || action.providerTypes.length === 0) return null;
        const targetNodes = activeNodes.filter(n => action.providerTypes!.includes(n.type));
        if (targetNodes.length === 0) return null;
        const node = this.selectNodeByCapacity(targetNodes);
        const domain = this.getBestDomainForNode(node, activeDomains);
        if (!domain) return null;
        return this.createDecision(node, domain, undefined, 100, `Rule matched: use_provider ${node.type}`, ruleId, targetNodes.length > 1);
      }

      case "use_pool": {
        if (!action.poolIds || action.poolIds.length === 0) return null;
        const targetPools = pools.filter(p => action.poolIds!.includes(p.id) && p.status === "active");
        if (targetPools.length === 0) return null;
        const pool = targetPools[0];
        const node = activeNodes.find(n => n.id === pool.nodeId);
        if (!node) return null;
        const domain = this.getBestDomainForNode(node, activeDomains);
        if (!domain) return null;
        return this.createDecision(node, domain, pool, 100, `Rule matched: use_pool`, ruleId, targetPools.length > 1);
      }

      case "round_robin": {
        const targetNodes = action.nodeIds 
          ? activeNodes.filter(n => action.nodeIds!.includes(n.id))
          : activeNodes;
        if (targetNodes.length === 0) return null;
        
        const rrKey = `rule_${ruleId}`;
        const currentIndex = this.roundRobinCounters.get(rrKey) || 0;
        const node = targetNodes[currentIndex % targetNodes.length];
        this.roundRobinCounters.set(rrKey, currentIndex + 1);
        
        const domain = this.getBestDomainForNode(node, activeDomains);
        if (!domain) return null;
        return this.createDecision(node, domain, undefined, 100, `Rule matched: round_robin (index ${currentIndex})`, ruleId, true);
      }

      case "weighted": {
        if (!action.nodeIds || !action.weights || action.nodeIds.length !== action.weights.length) return null;
        const targetNodes = action.nodeIds
          .map((id, i) => ({ node: activeNodes.find(n => n.id === id), weight: action.weights![i] }))
          .filter(item => item.node !== undefined) as { node: Node; weight: number }[];
        
        if (targetNodes.length === 0) return null;
        
        const totalWeight = targetNodes.reduce((sum, item) => sum + item.weight, 0);
        let random = Math.random() * totalWeight;
        
        let selectedNode: Node | null = null;
        for (const item of targetNodes) {
          random -= item.weight;
          if (random <= 0) {
            selectedNode = item.node;
            break;
          }
        }
        
        if (!selectedNode) selectedNode = targetNodes[0].node;
        const domain = this.getBestDomainForNode(selectedNode, activeDomains);
        if (!domain) return null;
        return this.createDecision(selectedNode, domain, undefined, 100, `Rule matched: weighted`, ruleId, true);
      }

      case "failover": {
        const primaryNodes = action.nodeIds 
          ? activeNodes.filter(n => action.nodeIds!.includes(n.id) && !this.isInFailover(n.id))
          : [];
        const fallbackNodes = action.fallbackNodeIds
          ? activeNodes.filter(n => action.fallbackNodeIds!.includes(n.id) && !this.isInFailover(n.id))
          : [];

        const node = primaryNodes[0] || fallbackNodes[0];
        if (!node) return null;
        
        const domain = this.getBestDomainForNode(node, activeDomains);
        if (!domain) return null;
        
        const usingFallback = primaryNodes.length === 0;
        return this.createDecision(
          node, 
          domain, 
          undefined, 
          usingFallback ? 80 : 100, 
          `Rule matched: failover (${usingFallback ? "using fallback" : "primary"})`,
          ruleId,
          fallbackNodes.length > 0
        );
      }

      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Capacity guardrails — SINGLE SOURCE OF TRUTH (audit 2026-06-22)
  // Every routing path (manual rules AND defaultRouting) funnels capacity checks
  // through these helpers so a rule can never bypass warmup/daily/reputation
  // throttle limits. `sentToday`/`sentThisHour` caps are lowered by the
  // reputation soft-drain throttle, so honoring capacity here also honors it.
  // ---------------------------------------------------------------------------
  // Reputation soft-drain throttle factor in (0,1]. Defensive: any bad/missing
  // value falls back to 1.0 (full speed) — a corrupt factor must NEVER silently
  // halt sending. factor === 1.0 reproduces the original capacity behavior exactly.
  private getThrottleFactor(node: Node): number {
    const f = parseFloat(String((node as any).reputationThrottleFactor ?? "1"));
    if (!Number.isFinite(f) || f <= 0 || f > 1) return 1;
    return f;
  }

  private isNodeWithinCapacity(node: Node): boolean {
    const throttle = this.getThrottleFactor(node);
    if (node.maxPerHour) {
      const effHour = Math.floor(node.maxPerHour * throttle);
      if ((node.sentThisHour || 0) >= effHour) return false;
    }
    if (node.maxPerDay) {
      const effDay = Math.floor(node.maxPerDay * throttle);
      if ((node.sentToday || 0) >= effDay) return false;
    }
    return true;
  }

  private isDomainWithinCapacity(domain: SendingDomain): boolean {
    const dailyLimit = this.getWarmupDailyLimitForDay(domain.warmupDay || 0);
    return (domain.sentToday || 0) < dailyLimit;
  }

  private isDecisionWithinSafetyLimits(decision: RoutingDecision): boolean {
    return (
      this.isNodeWithinCapacity(decision.node) &&
      this.isDomainWithinCapacity(decision.domain)
    );
  }

  private async defaultRouting(
    context: RoutingContext,
    activeNodes: Node[],
    activeDomains: SendingDomain[]
  ): Promise<RoutingDecision | null> {
    const { contact, campaign } = context;

    const eligibleNodes = activeNodes.filter(n => this.isNodeWithinCapacity(n));

    if (eligibleNodes.length === 0) return null;

    const establishedNodes = eligibleNodes.filter(n => {
      const warmupDay = n.warmupDay ?? 60;
      return warmupDay >= 30;
    });
    const warmupNodes = eligibleNodes.filter(n => {
      const warmupDay = n.warmupDay ?? 0;
      return warmupDay < 30;
    });

    let selectedNode: Node;
    const tierReasons: string[] = [];

    if (establishedNodes.length > 0 && warmupNodes.length > 0) {
      const roll = Math.random() * 100;
      if (roll < TIER_WEIGHTS.established) {
        selectedNode = this.selectNodeByCapacity([...establishedNodes]);
        tierReasons.push(`tier:established(${TIER_WEIGHTS.established}%)`);
      } else {
        selectedNode = this.selectNodeByCapacity([...warmupNodes]);
        tierReasons.push(`tier:warmup(${TIER_WEIGHTS.warmup}%)`);
      }
    } else if (establishedNodes.length > 0) {
      selectedNode = this.selectNodeByCapacity([...establishedNodes]);
      tierReasons.push("tier:established-only");
    } else {
      selectedNode = this.selectNodeByCapacity([...warmupNodes]);
      tierReasons.push("tier:warmup-only");
    }

    const eligibleDomains = activeDomains.filter(d => this.isDomainWithinCapacity(d));

    if (eligibleDomains.length === 0) return null;

    const batchDomain = this.getBatchDomain(campaign.id, eligibleDomains);
    const selectedDomain = batchDomain || this.getBestDomainForNode(selectedNode, eligibleDomains) || eligibleDomains[0];

    const score = this.calculateCandidateScore(selectedNode, selectedDomain, contact, campaign);
    const allReasons = [...tierReasons, ...score.reasons];

    if (batchDomain) {
      allReasons.push(`batch-domain:${batchDomain.domain}`);
    }

    return this.createDecision(
      selectedNode,
      selectedDomain,
      undefined,
      score.score,
      allReasons.join(", "),
      undefined,
      eligibleNodes.length > 1
    );
  }

  private calculateCandidateScore(
    node: Node,
    domain: SendingDomain,
    contact: Contact,
    campaign: Campaign
  ): { score: number; reasons: string[] } {
    let score = 50;
    const reasons: string[] = [];

    const dailyLimit = this.getWarmupDailyLimitForDay(domain.warmupDay || 0);
    const domainUsagePercent = dailyLimit > 0 ? ((domain.sentToday || 0) / dailyLimit) * 100 : 100;
    
    if (domainUsagePercent < 50) {
      score += 20;
      reasons.push("domain-capacity:high");
    } else if (domainUsagePercent < 80) {
      score += 10;
      reasons.push("domain-capacity:medium");
    } else {
      reasons.push("domain-capacity:low");
    }

    if (domain.warmupStatus === "ready" || domain.warmupStatus === "active") {
      score += 30;
      reasons.push("warmup:complete");
    } else {
      score += 10;
      reasons.push(`warmup:day-${domain.warmupDay}`);
    }

    const nodeUsagePercent = node.maxPerDay 
      ? ((node.sentToday || 0) / node.maxPerDay) * 100 
      : 0;
    if (nodeUsagePercent < 50) {
      score += 15;
      reasons.push("node-capacity:high");
    } else if (nodeUsagePercent < 80) {
      score += 5;
      reasons.push("node-capacity:medium");
    }

    if (domain.dkimStatus === "verified") score += 10;
    if (domain.spfStatus === "verified") score += 10;
    if (domain.dmarcStatus === "verified") score += 10;

    if (contact.country) {
      score += 5;
      reasons.push("geo-aware");
    }

    const engagementScore = parseFloat(String(domain.engagementScore)) || 0;
    if (engagementScore >= 90) {
      score += 15;
      reasons.push("engagement:excellent");
    } else if (engagementScore >= 70) {
      score += 10;
      reasons.push("engagement:good");
    } else if (engagementScore < 50) {
      score -= 10;
      reasons.push("engagement:poor");
    }

    return { score, reasons };
  }

  private getWarmupDailyLimitForDay(warmupDay: number): number {
    return getWarmupDailyLimit(warmupDay);
  }

  private getBestDomainForNode(node: Node, domains: SendingDomain[]): SendingDomain | null {
    const eligibleDomains = domains.filter(d => this.isDomainWithinCapacity(d));

    if (eligibleDomains.length === 0) return null;

    eligibleDomains.sort((a, b) => {
      const aReady = a.warmupStatus === "ready" ? 1 : 0;
      const bReady = b.warmupStatus === "ready" ? 1 : 0;
      if (aReady !== bReady) return bReady - aReady;
      
      const aEngagement = parseFloat(String(a.engagementScore)) || 0;
      const bEngagement = parseFloat(String(b.engagementScore)) || 0;
      return bEngagement - aEngagement;
    });

    return eligibleDomains[0];
  }

  private getBestNodeForDomain(domain: SendingDomain, nodes: Node[]): Node | null {
    const eligibleNodes = nodes.filter(n => this.isNodeWithinCapacity(n));

    if (eligibleNodes.length === 0) return null;

    if (domain.nodeId) {
      const preferredNode = eligibleNodes.find(n => n.id === domain.nodeId);
      if (preferredNode) return preferredNode;
    }

    return this.selectNodeByCapacity(eligibleNodes);
  }

  private selectNodeByCapacity(nodes: Node[]): Node {
    nodes.sort((a, b) => {
      const aUsage = a.maxPerDay ? (a.sentToday || 0) / a.maxPerDay : 0;
      const bUsage = b.maxPerDay ? (b.sentToday || 0) / b.maxPerDay : 0;
      return aUsage - bUsage;
    });
    return nodes[0];
  }

  private createDecision(
    node: Node,
    domain: SendingDomain,
    pool: IpPool | undefined,
    score: number,
    reason: string,
    matchedRuleId: number | undefined,
    fallbackAvailable: boolean
  ): RoutingDecision {
    return {
      node,
      domain,
      pool,
      score,
      reason,
      matchedRuleId,
      fallbackAvailable,
    };
  }

  private isInFailover(nodeId: number): boolean {
    const state = this.failoverState.get(nodeId);
    if (!state) return false;
    if (new Date() > state.retryAfter) {
      this.failoverState.delete(nodeId);
      return false;
    }
    return true;
  }

  markNodeFailure(nodeId: number, retryAfterMinutes: number = 5): void {
    this.failoverState.set(nodeId, {
      failedAt: new Date(),
      retryAfter: new Date(Date.now() + retryAfterMinutes * 60 * 1000),
    });
  }

  clearNodeFailure(nodeId: number): void {
    this.failoverState.delete(nodeId);
  }

  private async recordRuleMatch(ruleId: number): Promise<void> {
    try {
      const rule = await storage.getRoutingRule(ruleId);
      if (rule) {
        await storage.updateRoutingRule(ruleId, {
          matchesCount: (rule.matchesCount || 0) + 1,
          lastMatchedAt: new Date(),
        });
      }
    } catch (error) {
      console.error("Failed to record rule match:", error);
    }
  }

  private getBatchDomain(campaignId: number, eligibleDomains: SendingDomain[]): SendingDomain | null {
    if (eligibleDomains.length <= 1) return eligibleDomains[0] || null;

    const mapping = this.batchDomainMap.get(campaignId);
    if (mapping) {
      const elapsed = Date.now() - mapping.assignedAt;
      const expired = elapsed > 10 * 60 * 1000;
      const cycled = mapping.emailCount >= this.BATCH_DOMAIN_CYCLE_SIZE;

      if (!expired && !cycled) {
        const currentDomain = eligibleDomains.find(d => d.id === mapping.domainId);
        if (currentDomain) {
          mapping.emailCount++;
          return currentDomain;
        }
      }
    }

    const currentDomainId = mapping?.domainId;
    const otherDomains = eligibleDomains.filter(d => d.id !== currentDomainId);
    const nextDomain = otherDomains.length > 0 ? otherDomains[0] : eligibleDomains[0];

    this.batchDomainMap.set(campaignId, {
      domainId: nextDomain.id,
      assignedAt: Date.now(),
      emailCount: 1,
    });

    return nextDomain;
  }

  recordBatchSend(campaignId: number): void {
    const mapping = this.batchDomainMap.get(campaignId);
    if (mapping) {
      mapping.emailCount++;
    }
  }

  getBatchDomainAssignments(): Array<{ campaignId: number; domainId: number; emailCount: number; assignedAt: number }> {
    return Array.from(this.batchDomainMap.entries()).map(([campaignId, m]) => ({
      campaignId,
      domainId: m.domainId,
      emailCount: m.emailCount,
      assignedAt: m.assignedAt,
    }));
  }

  getRoutingStats(): {
    roundRobinCounters: Record<string, number>;
    failoverState: Array<{ nodeId: number; failedAt: Date; retryAfter: Date }>;
    tierWeights: typeof TIER_WEIGHTS;
    batchDomainAssignments: number;
  } {
    return {
      roundRobinCounters: Object.fromEntries(this.roundRobinCounters),
      failoverState: Array.from(this.failoverState.entries()).map(([nodeId, state]) => ({
        nodeId,
        ...state,
      })),
      tierWeights: { ...TIER_WEIGHTS },
      batchDomainAssignments: this.batchDomainMap.size,
    };
  }
}

export const routingEngine = new RoutingEngine();
