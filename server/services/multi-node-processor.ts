import { storage } from "../storage";
import { getProvider } from "../providers";
import type { Node, SendingDomain, Campaign, SendQueue, NodeRoutingConfig } from "@shared/schema";
import { getWarmupDailyLimit, getWarmupStepFromTotalSent } from "@shared/schema";
import { injectTracking } from "./email-tracking";
import { resolveContactLanguage, renderTranslations, injectBrandAssets, injectHtmlComponents, type BrandAssets, type HtmlComponentContext } from "./localization";
import { ispThrottleManager } from "./isp-throttle-manager";
import { bounceClassifier } from "./bounce-classifier";
import { nodeHealthMonitor } from "./node-health-monitor";
import { coldStartBaseline } from "./cold-start-baseline";
import { telemetryCollector } from "./telemetry-collector";
import { createLogger } from "../utils/structured-logger";

const slog = createLogger("multi-node-processor");

const NODE_COOLOFF_DURATION_MS = 5 * 60 * 1000;
const GREYLIST_COOLOFF_DURATION_MS = 4 * 60 * 60 * 1000;

const GREYLIST_PATTERNS = [
  /421 4\.7\.\d+.*grey/i,
  /450 4\.7\.\d+.*grey/i,
  /greylisted/i,
  /greylist/i,
  /grey.*list/i,
  /421.*try again later/i,
  /450.*try again later/i,
];

function isGreylistResponse(error: string): boolean {
  return GREYLIST_PATTERNS.some(p => p.test(error));
}
const MIN_SEND_INTERVAL_MS = 100;
const MAX_SEND_INTERVAL_MS = 500;
const MIN_ENGAGEMENT_RATE_THRESHOLD = 0.01;
const MAX_COMPLAINT_RATE_THRESHOLD = 0.001;
const MIN_SENT_FOR_ENGAGEMENT_CHECK = 5000;
const ENGAGEMENT_GRACE_PERIOD_MS = 4 * 60 * 60 * 1000;
const VPS_GMAIL_WARMUP_LIMIT = 50;

export interface BrainDeliveryPayload {
  recipientEmail: string;
  contactId: number;
  renderedSubject: string;
  renderedHtml: string;
  renderedText?: string;
  fromEmail: string;
  fromName?: string;
  replyTo?: string;
  unsubscribeUrl: string;
  unsubscribeMailto?: string;
  campaignId: number;
  brandId?: number;
  engagementScore?: number;
  preferredNodeType?: "smtp" | "ses" | "mailgun" | "sendgrid";
  metadata?: Record<string, string>;
}

export interface BrainBatchPayload {
  campaignId: number;
  emails: BrainDeliveryPayload[];
  routingPreference?: "priority" | "weighted" | "overflow";
  maxConcurrent?: number;
}

// Priority tiers for failover routing (VPS → SES → Mailgun)
const PRIORITY_TIERS: Record<string, number> = {
  smtp: 1,      // VPS/SMTP - primary for warmup
  ses: 2,       // SES - bulk failover
  mailgun: 3,   // Mailgun - emergency failover
  sendgrid: 3,  // SendGrid - emergency failover
};

// Bulk provider types that can handle high volume
const BULK_PROVIDERS = ["ses", "mailgun", "sendgrid"];

// Gmail domain detection for warmup targeting
const GMAIL_DOMAINS = ["gmail.com", "googlemail.com"];

// SMTP error classification for intelligent failover
const SMTP_ERROR_TYPES = {
  PERMANENT: [550, 551, 552, 553, 554], // Hard bounces - suppress recipient
  TEMPORARY: [421, 450, 451, 452],       // Soft bounces - retry later
  RATE_LIMIT: [429],                     // Rate limited - cooloff node
  AUTH_FAILURE: [535, 534],              // Auth issues - pause node
};

const hourlyCounters: Map<string, { count: number; resetAt: number }> = new Map();
const gmailWarmupCounters: Map<number, { count: number; resetAt: number }> = new Map(); // Per-node Gmail warmup tracking

// Warmup Volume Governance: Hard daily lock tracking per node
const warmupLockedNodes: Map<number, { lockedAt: number; resetAt: number; dailyLimit: number; sentCount: number; warmupDay: number }> = new Map();

// ISP-Blocked Node Registry: Map nodeId → Set of ISPs that should NOT use this node
// Used when a specific IP is blacklisted at certain ISPs (e.g., Spamhaus cached at Microsoft/Apple)
const ispBlockedNodes: Map<number, Set<string>> = new Map();

const OUTLOOK_DOMAINS = ["outlook.com", "hotmail.com", "live.com", "msn.com", "outlook.co.uk", "hotmail.co.uk", "live.co.uk", "outlook.de", "outlook.fr", "outlook.com.br", "hotmail.fr", "hotmail.de", "hotmail.it", "hotmail.es", "hotmail.com.br", "live.fr", "live.de", "live.it", "live.com.au"];
const ICLOUD_DOMAINS = ["icloud.com", "me.com", "mac.com"];
const GMX_DOMAINS = ["gmx.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch", "web.de"];

function getRecipientIspGroup(email: string): string {
  const domain = email.split("@")[1]?.toLowerCase() || "";
  if (OUTLOOK_DOMAINS.includes(domain)) return "outlook";
  if (ICLOUD_DOMAINS.includes(domain)) return "icloud";
  if (GMX_DOMAINS.includes(domain)) return "gmx";
  if (domain.includes("gmail") || domain.includes("googlemail")) return "gmail";
  return "other";
}

function isNodeBlockedForIsp(nodeId: number, recipientEmail: string): boolean {
  const blockedIsps = ispBlockedNodes.get(nodeId);
  if (!blockedIsps || blockedIsps.size === 0) return false;
  const isp = getRecipientIspGroup(recipientEmail);
  return blockedIsps.has(isp);
}

export function blockNodeForIsp(nodeId: number, isp: string): void {
  if (!ispBlockedNodes.has(nodeId)) ispBlockedNodes.set(nodeId, new Set());
  ispBlockedNodes.get(nodeId)!.add(isp);
  slog.warn("node_isp_blocked", { nodeId, isp, reason: "Manual ISP block — routing around blacklisted IP" });
}

export function unblockNodeForIsp(nodeId: number, isp: string): void {
  const blockedIsps = ispBlockedNodes.get(nodeId);
  if (blockedIsps) {
    blockedIsps.delete(isp);
    slog.info("node_isp_unblocked", { nodeId, isp });
  }
}

export function getIspBlockedNodes(): Record<number, string[]> {
  const result: Record<number, string[]> = {};
  for (const [nodeId, isps] of ispBlockedNodes) {
    result[nodeId] = Array.from(isps);
  }
  return result;
}

// Block Node 7 (142.44.211.13) for Outlook, iCloud, and GMX (Spamhaus cached listing)
blockNodeForIsp(7, "outlook");
blockNodeForIsp(7, "icloud");
blockNodeForIsp(7, "gmx");

function isWarmupLocked(nodeId: number): boolean {
  const lock = warmupLockedNodes.get(nodeId);
  if (!lock) return false;
  if (Date.now() >= lock.resetAt) {
    warmupLockedNodes.delete(nodeId);
    return false;
  }
  return true;
}

function getWarmupLockInfo(nodeId: number): { dailyLimit: number; sentCount: number; warmupDay: number } | null {
  const lock = warmupLockedNodes.get(nodeId);
  if (!lock || Date.now() >= lock.resetAt) return null;
  return { dailyLimit: lock.dailyLimit, sentCount: lock.sentCount, warmupDay: lock.warmupDay };
}

function setWarmupLock(nodeId: number, dailyLimit: number, sentCount: number, warmupDay: number): void {
  const now = new Date();
  const resetAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0).getTime();
  warmupLockedNodes.set(nodeId, {
    lockedAt: Date.now(),
    resetAt,
    dailyLimit,
    sentCount,
    warmupDay,
  });
  slog.warn("warmup_locked", {
    nodeId,
    warmupDay,
    sentCount,
    dailyLimit,
    message: `Node ${nodeId} warmup locked at ${sentCount}/${dailyLimit} for Day ${warmupDay}`,
  });
}

export function getWarmupGovernanceStatus(): {
  lockedNodes: Array<{ nodeId: number; dailyLimit: number; sentCount: number; warmupDay: number; lockedAt: number; resetAt: number }>;
  totalWarmupLocked: number;
} {
  const lockedNodes: Array<{ nodeId: number; dailyLimit: number; sentCount: number; warmupDay: number; lockedAt: number; resetAt: number }> = [];
  const now = Date.now();
  warmupLockedNodes.forEach((lock, nodeId) => {
    if (now < lock.resetAt) {
      lockedNodes.push({ nodeId, ...lock });
    }
  });
  return { lockedNodes, totalWarmupLocked: lockedNodes.length };
}

// Failover audit log for enterprise debugging
export interface FailoverEvent {
  timestamp: Date;
  campaignId: number;
  queueItemId: number;
  recipientEmail: string;
  failedNodeId: number;
  failoverNodeId: number | null;
  errorCode: number | null;
  errorMessage: string;
  action: "retry" | "suppress" | "defer" | "failed";
}

const failoverAuditLog: FailoverEvent[] = [];

function isGmailRecipient(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase();
  return GMAIL_DOMAINS.includes(domain);
}

function getGmailWarmupCount(nodeId: number): number {
  const counter = gmailWarmupCounters.get(nodeId);
  const now = Date.now();
  const dayStart = new Date().setHours(0, 0, 0, 0);
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;
  
  if (!counter || now >= counter.resetAt) {
    gmailWarmupCounters.delete(nodeId);
    return 0;
  }
  return counter.count;
}

function incrementGmailWarmupCount(nodeId: number): void {
  const now = Date.now();
  const dayEnd = new Date().setHours(23, 59, 59, 999);
  const counter = gmailWarmupCounters.get(nodeId);
  
  if (!counter || now >= counter.resetAt) {
    gmailWarmupCounters.set(nodeId, { count: 1, resetAt: dayEnd });
  } else {
    counter.count++;
  }
}


function logFailoverEvent(event: FailoverEvent): void {
  failoverAuditLog.push(event);
  if (failoverAuditLog.length > 1000) {
    failoverAuditLog.shift();
  }
  slog.warn("failover", {
    campaignId: event.campaignId,
    queueItemId: event.queueItemId,
    recipient: event.recipientEmail,
    nodeId: event.failedNodeId,
    failoverNodeId: event.failoverNodeId || undefined,
    errorCode: event.errorCode || undefined,
    error: event.errorMessage,
    action: event.action,
  });
}

export function getFailoverAuditLog(): FailoverEvent[] {
  return [...failoverAuditLog];
}

function getRandomizedDelay(): number {
  return Math.floor(Math.random() * (MAX_SEND_INTERVAL_MS - MIN_SEND_INTERVAL_MS + 1)) + MIN_SEND_INTERVAL_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export interface NodeStatus {
  node: Node;
  isAvailable: boolean;
  dailyLimit: number;
  remaining: number;
  hourlyRemaining?: number;
  reason?: string;
  inCooloff?: boolean;
  weight?: number;
}

export interface ProcessingResult {
  processed: number;
  successful: number;
  failed: number;
  skippedWarmup: number;
  nodeResults: Record<number, { sent: number; failed: number; paused: boolean }>;
}

export class MultiNodeProcessor {
  private nodeIndex: number = 0;
  private brainDomainIndex: number = 0;

  async getNodeStatuses(nodeIds: number[]): Promise<NodeStatus[]> {
    const statuses: NodeStatus[] = [];
    const now = new Date();

    for (const nodeId of nodeIds) {
      const node = await storage.getNode(nodeId);
      if (!node) continue;

      let isAvailable = true;
      let dailyLimit = node.maxPerDay || 10000;
      let remaining = dailyLimit - (node.sentToday || 0);
      let reason: string | undefined;
      let inCooloff = false;

      if (node.cooloffUntil && now < new Date(node.cooloffUntil)) {
        isAvailable = false;
        inCooloff = true;
        const remainingSecs = Math.ceil((new Date(node.cooloffUntil).getTime() - now.getTime()) / 1000);
        reason = `Node in cooloff (${remainingSecs}s remaining)`;
      }

      if (isAvailable && isWarmupLocked(node.id)) {
        const lockInfo = getWarmupLockInfo(node.id);
        isAvailable = false;
        reason = `Warmup locked at ${lockInfo?.sentCount}/${lockInfo?.dailyLimit} for Day ${lockInfo?.warmupDay}`;
      } else if (isAvailable && node.status !== "active") {
        isAvailable = false;
        reason = `Node is ${node.status}`;
      } else if (isAvailable && node.warmupEnabled) {
        const warmupDay = await this.getOrAdvanceWarmupDay(node);
        const scheduledLimit = getWarmupDailyLimit(warmupDay);
        dailyLimit = scheduledLimit;
        remaining = dailyLimit - (node.sentToday || 0);

        if (remaining <= 0) {
          setWarmupLock(node.id, dailyLimit, node.sentToday || 0, warmupDay);
          isAvailable = false;
          reason = `Warmup locked at ${node.sentToday || 0}/${dailyLimit} for Day ${warmupDay}`;
        }
      } else if (isAvailable) {
        if (remaining <= 0) {
          isAvailable = false;
          reason = `Daily limit reached (${dailyLimit}/day)`;
        }
      }

      statuses.push({
        node,
        isAvailable,
        dailyLimit,
        remaining: Math.max(0, remaining),
        reason,
        inCooloff,
      });
    }

    return statuses;
  }

  /**
   * Get current warmup step for a node.
   * Warmup step advances based on cumulative total sends, NOT calendar days.
   * If no emails sent on a day, warmup doesn't advance.
   */
  private async getOrAdvanceWarmupDay(node: Node): Promise<number> {
    if (!node.warmupEnabled) {
      return 0;
    }
    
    const totalSent = node.warmupTotalSent || 0;
    const correctStep = getWarmupStepFromTotalSent(totalSent);
    
    if (correctStep !== (node.warmupDay || 1)) {
      const newDailyLimit = getWarmupDailyLimit(correctStep);
      await storage.updateNode(node.id, { warmupDay: correctStep, maxPerDay: newDailyLimit });
      console.log(`[Warmup] Node ${node.name} advanced to step ${correctStep} (total sent: ${totalSent}, new daily limit: ${newDailyLimit})`);
    }
    
    if (correctStep > 0) {
      return correctStep;
    }
    
    return node.warmupDay || 1;
  }

  private async putNodeInCooloff(nodeId: number): Promise<void> {
    const cooloffUntil = new Date(Date.now() + NODE_COOLOFF_DURATION_MS);
    await storage.updateNode(nodeId, { cooloffUntil });
  }

  selectNextNode(statuses: NodeStatus[]): NodeStatus | null {
    const available = statuses.filter(s => s.isAvailable && s.remaining > 0);
    if (available.length === 0) return null;

    const selected = available[this.nodeIndex % available.length];
    this.nodeIndex++;
    return selected;
  }

  /**
   * Priority-based node selection with failover (VPS → SES → Mailgun)
   * Implements the document's routing strategy:
   * - Priority 1: VPS for warmup (first 50 Gmail sends daily)
   * - Priority 2: SES for bulk sending
   * - Priority 3: Mailgun/SendGrid for emergency failover
   */
  selectPriorityNode(
    statuses: NodeStatus[],
    nodeConfig: NodeRoutingConfig[],
    recipientEmail: string,
    excludeNodeIds: number[] = []
  ): NodeStatus | null {
    const available = statuses.filter(s => {
      if (!s.isAvailable || s.remaining <= 0) return false;
      if (excludeNodeIds.includes(s.node.id)) return false;
      if (isNodeBlockedForIsp(s.node.id, recipientEmail)) return false;
      const config = nodeConfig.find(c => c.nodeId === s.node.id);
      return config?.isActive !== false;
    });
    
    if (available.length === 0) return null;

    const isGmail = isGmailRecipient(recipientEmail);
    
    // Sort by priority tier (lower = higher priority)
    const sorted = available.sort((a, b) => {
      const tierA = PRIORITY_TIERS[a.node.type] ?? 99;
      const tierB = PRIORITY_TIERS[b.node.type] ?? 99;
      return tierA - tierB;
    });

    // For Gmail recipients, check if VPS warmup quota is available
    if (isGmail) {
      const vpsNodes = sorted.filter(s => s.node.type === "smtp");
      for (const vps of vpsNodes) {
        const gmailCount = getGmailWarmupCount(vps.node.id);
        if (gmailCount < VPS_GMAIL_WARMUP_LIMIT) {
          return vps; // Use VPS for Gmail warmup
        }
      }
      // VPS Gmail quota exhausted - explicitly select non-VPS node (SES/Mailgun)
      const nonVpsNodes = sorted.filter(s => s.node.type !== "smtp");
      if (nonVpsNodes.length > 0) {
        return nonVpsNodes[0]; // Use SES or Mailgun for Gmail after quota
      }
    }

    // Return highest priority available node
    return sorted[0];
  }

  /**
   * Get next failover node after a send failure
   */
  getFailoverNode(
    statuses: NodeStatus[],
    nodeConfig: NodeRoutingConfig[],
    recipientEmail: string,
    failedNodeId: number,
    previouslyTriedNodeIds: number[]
  ): NodeStatus | null {
    const excludeIds = [...previouslyTriedNodeIds, failedNodeId];
    return this.selectPriorityNode(statuses, nodeConfig, recipientEmail, excludeIds);
  }

  /**
   * Smart Overflow Routing - ensures same-day delivery for daily campaigns
   * Strategy:
   * 1. First use VPS warmup nodes up to their daily limits (for IP reputation building)
   * 2. When ALL warmup nodes are exhausted, switch 100% to bulk providers (Mailgun/AWS SES)
   * 3. Bulk providers handle unlimited volume to complete campaigns same-day
   * 
   * This ensures:
   * - Daily promos are delivered on the correct day
   * - VPS IP reputation continues building with warmup sends
   * - Mailgun/AWS take the relay when warmup capacity is used
   */
  selectOverflowNode(
    statuses: NodeStatus[],
    nodeConfig: NodeRoutingConfig[],
    recipientEmail: string
  ): NodeStatus | null {
    const available = statuses.filter(s => {
      if (!s.isAvailable || s.remaining <= 0) return false;
      if (isNodeBlockedForIsp(s.node.id, recipientEmail)) return false;
      const config = nodeConfig.find(c => c.nodeId === s.node.id);
      return config?.isActive !== false;
    });
    
    if (available.length === 0) return null;

    // Separate nodes into warmup and bulk categories
    const warmupNodes = available.filter(s => 
      s.node.type === "smtp" && s.node.warmupEnabled && s.remaining > 0
    );
    const bulkNodes = available.filter(s => 
      BULK_PROVIDERS.includes(s.node.type) && s.remaining > 0
    );

    // Strategy 1: If warmup nodes have capacity, use them first for reputation building
    if (warmupNodes.length > 0) {
      // For Gmail recipients, apply special warmup quota
      if (isGmailRecipient(recipientEmail)) {
        for (const vps of warmupNodes) {
          const gmailCount = getGmailWarmupCount(vps.node.id);
          if (gmailCount < VPS_GMAIL_WARMUP_LIMIT) {
            console.log(`[overflow] Using warmup node ${vps.node.name} for Gmail (${gmailCount}/${VPS_GMAIL_WARMUP_LIMIT})`);
            return vps;
          }
        }
        // Gmail quota exhausted on all VPS, fall through to bulk
      } else {
        // Non-Gmail: use warmup node with most remaining capacity
        const sorted = warmupNodes.sort((a, b) => b.remaining - a.remaining);
        console.log(`[overflow] Using warmup node ${sorted[0].node.name} (${sorted[0].remaining} remaining)`);
        return sorted[0];
      }
    }

    // Strategy 2: Warmup exhausted - switch 100% to bulk providers
    if (bulkNodes.length > 0) {
      // Sort bulk nodes by remaining capacity (favor nodes with more headroom)
      const sorted = bulkNodes.sort((a, b) => {
        // Primary: sort by remaining capacity
        const capacityDiff = b.remaining - a.remaining;
        if (capacityDiff !== 0) return capacityDiff;
        // Secondary: prefer SES over Mailgun (lower priority tier = better)
        const tierA = PRIORITY_TIERS[a.node.type] ?? 99;
        const tierB = PRIORITY_TIERS[b.node.type] ?? 99;
        return tierA - tierB;
      });
      
      // Round-robin across top bulk providers for load distribution
      const topBulk = sorted.slice(0, 3); // Top 3 bulk nodes
      const selected = topBulk[this.nodeIndex % topBulk.length];
      this.nodeIndex++;
      
      console.log(`[overflow] Warmup exhausted - routing to bulk provider ${selected.node.name} (${selected.remaining} remaining)`);
      return selected;
    }

    // Fallback: use any available node
    console.log(`[overflow] No optimal nodes - using fallback ${available[0].node.name}`);
    return available[0];
  }

  /**
   * Calculate total warmup capacity across all VPS nodes
   * Includes warmup governance lock status for each node
   */
  getWarmupCapacityStatus(statuses: NodeStatus[]): {
    totalWarmupCapacity: number;
    usedWarmupCapacity: number;
    remainingWarmup: number;
    allWarmupExhausted: boolean;
    lockedNodeCount: number;
  } {
    const warmupNodes = statuses.filter(s => 
      s.node.type === "smtp" && s.node.warmupEnabled
    );
    
    let totalWarmupCapacity = 0;
    let usedWarmupCapacity = 0;
    let lockedNodeCount = 0;
    
    for (const node of warmupNodes) {
      totalWarmupCapacity += node.dailyLimit;
      usedWarmupCapacity += (node.dailyLimit - node.remaining);
      if (isWarmupLocked(node.node.id)) {
        lockedNodeCount++;
      }
    }
    
    const remainingWarmup = warmupNodes.reduce((sum, n) => sum + n.remaining, 0);
    const allWarmupExhausted = remainingWarmup === 0;
    
    return { totalWarmupCapacity, usedWarmupCapacity, remainingWarmup, allWarmupExhausted, lockedNodeCount };
  }

  selectWeightedNode(
    statuses: NodeStatus[], 
    nodeConfig: NodeRoutingConfig[],
    providerWeights?: { ses?: number; mailgun?: number; sendgrid?: number; smtp?: number }
  ): NodeStatus | null {
    const available = statuses.filter(s => {
      if (!s.isAvailable || s.remaining <= 0) return false;
      const config = nodeConfig.find(c => c.nodeId === s.node.id);
      return config?.isActive !== false;
    });
    if (available.length === 0) return null;

    // If provider weights specified, use bucket-normalized selection (70/20/10 split)
    if (providerWeights) {
      // Group nodes by provider type
      const buckets: Record<string, NodeStatus[]> = {};
      for (const s of available) {
        const pType = s.node.type;
        if (!buckets[pType]) buckets[pType] = [];
        buckets[pType].push(s);
      }

      // Calculate total provider weight for available buckets only
      let totalProviderWeight = 0;
      for (const pType of Object.keys(buckets)) {
        const weight = providerWeights[pType as keyof typeof providerWeights] ?? 10;
        totalProviderWeight += weight;
      }

      if (totalProviderWeight === 0) return available[0];

      // First, select provider bucket based on normalized provider weights
      let random = Math.random() * totalProviderWeight;
      let selectedBucket: NodeStatus[] = available;
      for (const pType of Object.keys(buckets)) {
        const weight = providerWeights[pType as keyof typeof providerWeights] ?? 10;
        random -= weight;
        if (random <= 0) {
          selectedBucket = buckets[pType];
          break;
        }
      }

      // Then, select node within bucket using node-level weights (round-robin within bucket)
      if (selectedBucket.length === 1) return selectedBucket[0];
      
      // Weight nodes within bucket using nodeConfig weights
      const bucketTotalWeight = selectedBucket.reduce((sum, s) => {
        const config = nodeConfig.find(c => c.nodeId === s.node.id);
        return sum + (config?.weight || 10);
      }, 0);

      random = Math.random() * bucketTotalWeight;
      for (const s of selectedBucket) {
        const config = nodeConfig.find(c => c.nodeId === s.node.id);
        const weight = config?.weight || 10;
        random -= weight;
        if (random <= 0) return s;
      }
      return selectedBucket[0];
    }

    // No provider weights - use simple node-level weighting
    const totalWeight = available.reduce((sum, s) => {
      const config = nodeConfig.find(c => c.nodeId === s.node.id);
      return sum + (config?.weight || 10);
    }, 0);

    if (totalWeight === 0) return available[0];

    let random = Math.random() * totalWeight;
    for (const status of available) {
      const config = nodeConfig.find(c => c.nodeId === status.node.id);
      const weight = config?.weight || 10;
      random -= weight;
      if (random <= 0) return status;
    }

    return available[0];
  }

  private getHourlyKey(campaignId: number, nodeId: number): string {
    return `${campaignId}-${nodeId}`;
  }

  private getHourlyCount(campaignId: number, nodeId: number): number {
    const key = this.getHourlyKey(campaignId, nodeId);
    const counter = hourlyCounters.get(key);
    const now = Date.now();
    
    if (!counter || now >= counter.resetAt) {
      hourlyCounters.delete(key);
      return 0;
    }
    return counter.count;
  }

  private incrementHourlyCount(campaignId: number, nodeId: number): void {
    const key = this.getHourlyKey(campaignId, nodeId);
    const counter = hourlyCounters.get(key);
    const now = Date.now();
    const currentHourStart = Math.floor(now / (60 * 60 * 1000)) * (60 * 60 * 1000);
    const nextHourStart = currentHourStart + 60 * 60 * 1000;

    if (!counter || now >= counter.resetAt) {
      hourlyCounters.set(key, { count: 1, resetAt: nextHourStart });
    } else {
      counter.count++;
    }
  }

  /**
   * Calculate effective hourly limit for a node, automatically adjusting based on warmup schedule.
   * Priority: min(warmup-based limit, manual safety cap)
   * - Nodes in warmup: hourly limit = (warmup daily limit / 24) capped by manual limit
   * - Nodes not in warmup: use manual limit as-is
   */
  private async getEffectiveHourlyLimit(nodeId: number, config: NodeRoutingConfig[]): Promise<number> {
    const nodeConf = config.find(c => c.nodeId === nodeId);
    const manualLimit = nodeConf?.hourlyLimit || 0;
    
    // If no manual limit set or unlimited (0), return a reasonable default
    if (manualLimit <= 0) return Infinity;
    
    // Fetch node to check warmup status
    const node = await storage.getNode(nodeId);
    if (!node) return manualLimit;
    
    // Only apply warmup schedule if node is in warmup mode
    if (!node.warmupEnabled) {
      return manualLimit; // Not in warmup, use manual limit
    }
    
    const warmupDay = node.warmupDay || 1;
    const scheduledDailyLimit = getWarmupDailyLimit(warmupDay);
    
    const warmupHourlyLimit = Math.max(1, Math.ceil(scheduledDailyLimit / 12));
    
    const effectiveLimit = Math.max(warmupHourlyLimit, manualLimit);
    
    console.log(`[warmup-auto] Node ${nodeId} Day ${warmupDay}: ScheduledDaily=${scheduledDailyLimit}, Hourly=${effectiveLimit}, Manual=${manualLimit}`);
    
    return effectiveLimit;
  }

  private async checkHourlyLimit(campaignId: number, nodeId: number, config: NodeRoutingConfig[]): Promise<boolean> {
    const effectiveLimit = await this.getEffectiveHourlyLimit(nodeId, config);
    if (effectiveLimit === Infinity) return true;
    
    const currentCount = this.getHourlyCount(campaignId, nodeId);
    return currentCount < effectiveLimit;
  }

  async processCampaignQueue(
    campaign: Campaign,
    limit: number = 100
  ): Promise<ProcessingResult & { engagementPaused?: boolean; engagementReason?: string }> {
    const result: ProcessingResult & { engagementPaused?: boolean; engagementReason?: string } = {
      processed: 0,
      successful: 0,
      failed: 0,
      skippedWarmup: 0,
      nodeResults: {},
    };

    const nodeIds = campaign.nodeIds || [];
    if (nodeIds.length === 0) {
      console.log(`Campaign ${campaign.id} has no nodes assigned`);
      return result;
    }

    // Log warmup capacity status for monitoring overflow routing
    const allNodeStatuses = await this.getNodeStatuses(nodeIds);
    const warmupStatus = this.getWarmupCapacityStatus(allNodeStatuses);
    if (warmupStatus.totalWarmupCapacity > 0) {
      console.log(`[overflow-status] Campaign ${campaign.id}: Warmup ${warmupStatus.usedWarmupCapacity}/${warmupStatus.totalWarmupCapacity} used, ${warmupStatus.remainingWarmup} remaining, locked: ${warmupStatus.lockedNodeCount}, bulk relay: ${warmupStatus.allWarmupExhausted ? "ACTIVE" : "standby"}`);
    }

    // Domain rotation support - use domainIds array if available, fallback to single domainId
    const domainIds = (campaign.domainIds && campaign.domainIds.length > 0) 
      ? campaign.domainIds 
      : (campaign.domainId ? [campaign.domainId] : []);
    
    if (domainIds.length === 0) {
      console.log(`Campaign ${campaign.id} has no valid domain`);
      return result;
    }

    // Load all domains for rotation
    const availableDomains: SendingDomain[] = [];
    for (const domId of domainIds) {
      const d = await storage.getDomain(domId);
      if (d) availableDomains.push(d);
    }
    
    if (availableDomains.length === 0) {
      console.log(`Campaign ${campaign.id} has no valid domains`);
      return result;
    }

    let domainIndex = 0; // For round-robin domain rotation

    // Engagement-based scaling check with protective measures
    // Uses combined engagement (opens + unique clicks) to account for email clients blocking tracking pixels
    if (campaign.sentCount && campaign.sentCount > 100) {
      const opens = campaign.openCount || 0;
      const clicks = campaign.clickCount || 0;
      const engagementCount = Math.max(opens, opens + clicks);
      const engagementRate = engagementCount / campaign.sentCount;
      const openRate = opens / campaign.sentCount;
      const clickRate = clicks / campaign.sentCount;
      const complaintRate = (campaign.complaintCount || 0) / campaign.sentCount;
      
      // Check if campaign is within the 4-hour grace period
      const campaignStartTime = campaign.statusUpdatedAt || campaign.scheduledAt || campaign.createdAt;
      const timeSinceStart = campaignStartTime ? Date.now() - new Date(campaignStartTime).getTime() : 0;
      const withinGracePeriod = timeSinceStart < ENGAGEMENT_GRACE_PERIOD_MS;
      
      // Check if this is a daily promo campaign (never pause, only throttle)
      const isDailyPromo = campaign.name?.toLowerCase().includes('daily') || 
                           campaign.name?.toLowerCase().includes('promo') ||
                           campaign.name?.toLowerCase().includes('bonus');
      
      // Complaint rate check (always enforced - this protects domain reputation)
      if (complaintRate > MAX_COMPLAINT_RATE_THRESHOLD && campaign.sentCount > MIN_SENT_FOR_ENGAGEMENT_CHECK) {
        result.engagementPaused = true;
        result.engagementReason = `Complaint rate ${(complaintRate * 100).toFixed(2)}% exceeds 0.1% threshold`;
        console.log(`Campaign ${campaign.id} auto-paused: ${result.engagementReason}`);
        await storage.updateCampaign(campaign.id, { 
          status: "paused",
          statusReason: `Auto-paused: ${result.engagementReason}`,
          statusUpdatedAt: new Date(),
        });
        return result;
      }
      
      // Engagement rate check (opens + clicks) with protective measures
      // Clicks count as confirmed opens since pixel tracking is unreliable
      if (engagementRate < MIN_ENGAGEMENT_RATE_THRESHOLD && campaign.sentCount > MIN_SENT_FOR_ENGAGEMENT_CHECK) {
        // Skip if within 4-hour grace period
        if (withinGracePeriod) {
          console.log(`Campaign ${campaign.id} engagement ${(engagementRate * 100).toFixed(1)}% (opens: ${opens}, clicks: ${clicks}) is low, but within 4-hour grace period - continuing`);
        } else if (isDailyPromo) {
          console.log(`Campaign ${campaign.id} is a daily promo with low engagement ${(engagementRate * 100).toFixed(1)}% - applying 50% throttle instead of pause`);
          limit = Math.max(10, Math.floor(limit / 2));
        } else if (clicks > 0) {
          // Has clicks but below threshold - throttle instead of pause since clicks prove real engagement
          console.log(`Campaign ${campaign.id} engagement ${(engagementRate * 100).toFixed(1)}% is low but has ${clicks} clicks proving real engagement - applying 50% throttle`);
          limit = Math.max(10, Math.floor(limit / 2));
        } else {
          // Zero clicks AND low open rate after grace period - genuine low engagement
          result.engagementPaused = true;
          result.engagementReason = `Engagement rate ${(engagementRate * 100).toFixed(1)}% below 1% minimum after ${campaign.sentCount} sends (opens: ${opens}, clicks: ${clicks})`;
          console.log(`Campaign ${campaign.id} auto-paused: ${result.engagementReason}`);
          await storage.updateCampaign(campaign.id, { 
            status: "paused",
            statusReason: `Auto-paused: ${result.engagementReason}`,
            statusUpdatedAt: new Date(),
          });
          return result;
        }
      }
    }

    // Get both pending and queued items (scheduler uses "queued", other flows use "pending")
    const pendingItems = await storage.getQueueByCampaign(campaign.id, "pending", limit);
    const queuedItems = await storage.getQueueByCampaign(campaign.id, "queued", limit - pendingItems.length);
    const queueItems = [...pendingItems, ...queuedItems].slice(0, limit);
    
    if (queueItems.length === 0) {
      return result;
    }

    for (const nodeId of nodeIds) {
      result.nodeResults[nodeId] = { sent: 0, failed: 0, paused: false };
    }

    for (const item of queueItems) {
      if (item.status === "deferred" || item.status === "queued") {
        await storage.updateQueueItem(item.id, { status: "pending", scheduledSendTime: null, error: null });
      }
      const contact = item.contactId ? await storage.getContact(item.contactId) : null;
      if (!contact) {
        await storage.updateQueueItem(item.id, { status: "failed", error: "Contact not found" });
        result.failed++;
        continue;
      }

      // Global Suppression List check (email-level)
      const suppressionCheck = await storage.getSuppression(contact.email);
      if (suppressionCheck) {
        await storage.updateQueueItem(item.id, { 
          status: "failed", 
          error: `Email suppressed: ${suppressionCheck.reason || "Global Suppression List"}` 
        });
        result.failed++;
        continue;
      }

      // Domain-level suppression check (for blocking entire domains)
      const domainSuppressed = await storage.isEmailDomainSuppressed(contact.email);
      if (domainSuppressed) {
        await storage.updateQueueItem(item.id, { 
          status: "failed", 
          error: `Domain suppressed: ${contact.email.split("@")[1]} is on domain suppression list` 
        });
        result.failed++;
        continue;
      }

      // Per-brand unsubscribe check: Skip contacts who have unsubscribed from this specific brand
      if (campaign.brandId && contact.id) {
        const isUnsubscribedFromBrand = await storage.isContactUnsubscribedFromBrand(contact.id, campaign.brandId);
        if (isUnsubscribedFromBrand) {
          await storage.updateQueueItem(item.id, { 
            status: "failed", 
            error: `Unsubscribed from brand: Contact has opted out of brand ID ${campaign.brandId}` 
          });
          result.failed++;
          continue;
        }
      }

      if (contact.status === "unsubscribed" || contact.status === "bounced" || contact.status === "complained") {
        await storage.updateQueueItem(item.id, { 
          status: "failed", 
          error: `Contact status: ${contact.status}` 
        });
        result.failed++;
        continue;
      }

      // Promotion Shield: Block BonusHunters from promotional campaigns
      const isPromotionalCampaign = campaign.campaignType === "promotional" || campaign.campaignType === "promo";
      const isBonusHunter = contact.financialSegment === "BonusHunter";
      const isPromoEligible = contact.promoEligible !== false;
      
      if (isPromotionalCampaign && (isBonusHunter || !isPromoEligible)) {
        await storage.updateQueueItem(item.id, { 
          status: "failed", 
          error: `Skipped: Contact ID ${contact.id} - Reason: Blocked Bonus Hunter (promoEligible=${isPromoEligible})` 
        });
        console.log(`[promotion-shield] Skipped: User ID ${contact.id} - Reason: Blocked Bonus Hunter`);
        result.failed++;
        continue;
      }

      // ISP-aware throttle check before attempting send
      const ispCheck = ispThrottleManager.canSendToIsp(nodeIds[0] || 0, contact.email, false);
      if (!ispCheck.allowed) {
        const retryTime = new Date(Date.now() + (ispCheck.waitMs || 60000));
        await storage.updateQueueItem(item.id, {
          status: "deferred",
          error: ispCheck.reason || "ISP throttle",
          scheduledSendTime: retryTime,
        });
        result.skippedWarmup++;
        continue;
      }

      let sendSuccess = false;
      let lastError: string | undefined;
      let attemptedNodes: number[] = [];

      const nodeConfig = campaign.nodeConfig || [];
      const isWeighted = campaign.routingStrategy === "weighted";

      for (let attempt = 0; attempt < nodeIds.length && !sendSuccess; attempt++) {
        const nodeStatuses = await this.getNodeStatuses(nodeIds);
        const availableStatuses: NodeStatus[] = [];
        for (const s of nodeStatuses) {
          if (!s.isAvailable || s.remaining <= 0) continue;
          if (attemptedNodes.includes(s.node.id)) continue;
          if (isWeighted) {
            const conf = nodeConfig.find(c => c.nodeId === s.node.id);
            if (conf && !conf.isActive) continue;
            const withinLimit = await this.checkHourlyLimit(campaign.id, s.node.id, nodeConfig);
            if (!withinLimit) continue;
          }
          // Per-node ISP throttle check with progressive warmup multiplier
          const nodeIspCheck = ispThrottleManager.canSendToIsp(s.node.id, contact.email, !!s.node.warmupEnabled, s.node.warmupDay || 0);
          if (!nodeIspCheck.allowed) continue;
          availableStatuses.push(s);
        }

        if (availableStatuses.length === 0) {
          if (attemptedNodes.length === 0) {
            result.skippedWarmup++;
            const nextRetry = new Date(Date.now() + 60 * 60 * 1000);
            await storage.updateQueueItem(item.id, { 
              status: "deferred",
              error: null,
              scheduledSendTime: nextRetry,
            });
          }
          break;
        }

        // Smart Overflow Routing: VPS warmup first, then bulk providers take the relay
        // This ensures same-day delivery for daily campaigns
        let selectedStatus: NodeStatus | null;
        if (isWeighted && nodeConfig.length > 0) {
          selectedStatus = this.selectWeightedNode(availableStatuses, nodeConfig, campaign.providerWeights || undefined);
        } else {
          // Use overflow routing: VPS warmup → Mailgun/AWS SES bulk providers
          // When warmup nodes are exhausted, bulk providers automatically take over
          selectedStatus = this.selectOverflowNode(availableStatuses, nodeConfig, contact.email);
        }
        
        if (!selectedStatus) break;
        const node = selectedStatus.node;
        attemptedNodes.push(node.id);
        result.processed++;

        try {
          // Rotate through available domains
          const domain = availableDomains[domainIndex % availableDomains.length];
          domainIndex++;
          
          const sendResult = await this.sendQueueItemDirect(item, contact, node, domain, campaign);

          if (sendResult.success) {
            sendSuccess = true;
            result.successful++;
            result.nodeResults[node.id].sent++;

            // Record ISP send for throttle tracking
            ispThrottleManager.recordSend(node.id, contact.email);

            const nodeUpdates: Record<string, any> = {
              sentToday: (node.sentToday || 0) + 1,
              sentThisHour: (node.sentThisHour || 0) + 1,
            };
            if (node.warmupEnabled) {
              nodeUpdates.warmupTotalSent = (node.warmupTotalSent || 0) + 1;
            }
            await storage.updateNode(node.id, nodeUpdates);

            if (node.warmupEnabled) {
              const newSentToday = (node.sentToday || 0) + 1;
              const warmupDay = node.warmupDay || 1;
              const warmupLimit = getWarmupDailyLimit(warmupDay);
              if (newSentToday >= warmupLimit && !isWarmupLocked(node.id)) {
                setWarmupLock(node.id, warmupLimit, newSentToday, warmupDay);
              }
            }

            if (isWeighted) {
              this.incrementHourlyCount(campaign.id, node.id);
            }

            if (node.type === "smtp" && isGmailRecipient(contact.email)) {
              incrementGmailWarmupCount(node.id);
            }

            await storage.resetBounceTracking(contact.email);

            if (node.warmupEnabled && !node.warmupStartedAt) {
              await storage.updateNode(node.id, {
                warmupStartedAt: new Date(),
                warmupDay: 1,
              });
            }

            // Randomized delay between sends to mimic human behavior and avoid burst detection
            const delay = getRandomizedDelay();
            await sleep(delay);
          } else {
            const errorMsg = sendResult.error || "Unknown error";
            const classification = bounceClassifier.recordBounce(contact.email, errorMsg, node.id);
            lastError = errorMsg;
            result.nodeResults[node.id].failed++;

            // Record connection error for health monitoring
            nodeHealthMonitor.recordConnectionError(node.id, errorMsg);

            // Check if ISP throttle - apply exponential backoff
            if (ispThrottleManager.isThrottleError(errorMsg)) {
              ispThrottleManager.recordThrottle(node.id, contact.email, classification.code, errorMsg);
            }
            
            if (classification.shouldSuppress) {
              await storage.createSuppression({
                email: contact.email,
                reason: `${classification.category}: ${classification.description} - ${errorMsg}`,
                source: "system",
              });
              logFailoverEvent({
                timestamp: new Date(),
                campaignId: campaign.id,
                queueItemId: item.id,
                recipientEmail: contact.email,
                failedNodeId: node.id,
                failoverNodeId: null,
                errorCode: classification.code,
                errorMessage: errorMsg,
                action: "suppress",
              });
              sendSuccess = true;
              result.failed++;
              await storage.updateQueueItem(item.id, {
                status: "failed",
                error: `Suppressed (${classification.category}): ${classification.description}`,
                attempts: (item.attempts || 0) + 1,
              });
              break;
            }
            
            if (isGreylistResponse(errorMsg)) {
              const greylistCooloffUntil = new Date(Date.now() + GREYLIST_COOLOFF_DURATION_MS);
              await storage.updateNode(node.id, { cooloffUntil: greylistCooloffUntil });
              slog.warn("greylisted_ip_paused", {
                campaignId: campaign.id,
                nodeId: node.id,
                recipient: contact.email,
                error: errorMsg,
                pauseHours: 4,
                cooloffUntil: greylistCooloffUntil.toISOString(),
              });
            } else if (classification.shouldCooloffNode) {
              await this.putNodeInCooloff(node.id);
            }
            
            // Enhanced retry logic with category-specific handling
            if (classification.shouldRetry && (item.attempts || 0) < classification.maxRetries) {
              const retryDelay = classification.retryDelayMs;
              const jitter = Math.random() * 10000;
              const retryTime = new Date(Date.now() + retryDelay + jitter);
              await storage.updateQueueItem(item.id, {
                status: "deferred",
                error: `${classification.category}: ${classification.description} (retry ${(item.attempts || 0) + 1}/${classification.maxRetries})`,
                attempts: (item.attempts || 0) + 1,
                scheduledSendTime: retryTime,
              });
              sendSuccess = true;
              break;
            }
            
            // Track soft bounces for escalation to GSL
            if (classification.category === "soft_bounce" || classification.category === "mailbox_full") {
              const tracking = await storage.incrementSoftBounce(contact.email, errorMsg);
              const SOFT_BOUNCE_THRESHOLD = 5;
              
              if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_THRESHOLD && !tracking.escalatedToGsl) {
                await storage.escalateBounceToGsl(contact.email);
                console.log(`[GSL] Escalated ${contact.email} after ${tracking.consecutiveSoftBounces} consecutive ${classification.category} bounces`);
              }
            }
            
            const nextNode = this.getFailoverNode(availableStatuses, nodeConfig, contact.email, node.id, attemptedNodes);
            logFailoverEvent({
              timestamp: new Date(),
              campaignId: campaign.id,
              queueItemId: item.id,
              recipientEmail: contact.email,
              failedNodeId: node.id,
              failoverNodeId: nextNode?.node.id || null,
              errorCode: classification.code,
              errorMessage: errorMsg,
              action: nextNode ? "retry" : "failed",
            });
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : "Unknown error";
          const classification = bounceClassifier.recordBounce(contact.email, lastError, node.id);
          result.nodeResults[node.id].failed++;
          nodeHealthMonitor.recordConnectionError(node.id, lastError);
          
          if (ispThrottleManager.isThrottleError(lastError)) {
            ispThrottleManager.recordThrottle(node.id, contact.email, classification.code, lastError);
          }
          
          if (isGreylistResponse(lastError)) {
            const greylistCooloffUntil = new Date(Date.now() + GREYLIST_COOLOFF_DURATION_MS);
            await storage.updateNode(node.id, { cooloffUntil: greylistCooloffUntil });
            slog.warn("greylisted_ip_paused", {
              campaignId: campaign.id,
              nodeId: node.id,
              recipient: contact.email,
              error: lastError,
              pauseHours: 4,
              cooloffUntil: greylistCooloffUntil.toISOString(),
            });
          } else if (classification.shouldCooloffNode) {
            await this.putNodeInCooloff(node.id);
          }
          
          const nextNode = this.getFailoverNode(availableStatuses, nodeConfig, contact.email, node.id, attemptedNodes);
          logFailoverEvent({
            timestamp: new Date(),
            campaignId: campaign.id,
            queueItemId: item.id,
            recipientEmail: contact.email,
            failedNodeId: node.id,
            failoverNodeId: nextNode?.node.id || null,
            errorCode: classification.code,
            errorMessage: lastError,
            action: nextNode ? "retry" : "failed",
          });
          
          console.error(`Error processing queue item ${item.id} on node ${node.id}:`, error);
        }
      }

      if (!sendSuccess && attemptedNodes.length > 0) {
        result.failed++;
        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: `Failed on all nodes after ${attemptedNodes.length} attempts: ${lastError}`,
          attempts: (item.attempts || 0) + attemptedNodes.length,
        });
      }
    }

    for (const nodeId of nodeIds) {
      const status = await this.getNodeStatuses([nodeId]);
      if (status[0] && !status[0].isAvailable && status[0].node.warmupEnabled) {
        result.nodeResults[nodeId].paused = true;
      }
    }

    if (result.successful > 0) {
      const actualSentCount = await storage.getQueueCountByCampaign(campaign.id, "sent");
      await storage.updateCampaign(campaign.id, { sentCount: actualSentCount });
    }

    return result;
  }

  private async sendQueueItemDirect(
    item: SendQueue,
    contact: { id: number; email: string; firstName?: string | null; lastName?: string | null; language?: string | null; country?: string | null },
    node: Node,
    domain: SendingDomain,
    campaign: Campaign
  ): Promise<{ success: boolean; error?: string }> {
    const provider = getProvider(node);
    if (!provider) {
      return { success: false, error: `Unknown provider type: ${node.type}` };
    }

    const template = campaign.templateId ? await storage.getTemplate(campaign.templateId) : null;
    
    // Get brand for dynamic asset injection
    const brand = campaign.brandId ? await storage.getBrand(campaign.brandId) : null;

    const appDomain = process.env.REPLIT_DEV_DOMAIN || domain.domain;
    const brandSuffix = campaign.brandId ? `/${campaign.brandId}` : "";
    const unsubscribeUrl = `https://${appDomain}/api/unsubscribe/${contact.id}${brandSuffix}`;
    const unsubscribePageUrl = `https://${appDomain}/unsubscribe/${contact.id}${brandSuffix}`;

    // Resolve contact language from explicit setting, country code, or brand default
    const contactLanguage = resolveContactLanguage(
      contact.language, 
      contact.country, 
      brand?.defaultLanguage
    );

    const variables: Record<string, string> = {
      "{{email}}": contact.email,
      "{{first_name}}": contact.firstName || "",
      "{{last_name}}": contact.lastName || "",
      "{{full_name}}": [contact.firstName, contact.lastName].filter(Boolean).join(" ") || contact.email,
      "{{unsubscribe_link}}": unsubscribePageUrl,
      "{{brand_name}}": brand?.name || "",
      "{{user_language}}": contactLanguage,
    };

    let subject = campaign.subject || template?.subject || "No Subject";
    let html = template?.html || "";
    let text = template?.plainText || "";

    // 1. Apply translations ({{ t.key }} placeholders)
    // Priority: Template translations > Brand translations (template translations from ZIP imports override brand defaults)
    let effectiveTranslations: Record<string, Record<string, string>> = {};
    
    // Start with brand translations
    if (brand?.translations) {
      try {
        effectiveTranslations = typeof brand.translations === 'string'
          ? JSON.parse(brand.translations)
          : brand.translations as Record<string, Record<string, string>>;
      } catch (e) {
        console.error("[multi-node-processor] Error parsing brand translations:", e);
      }
    }
    
    // Merge template translations on top (template overrides brand per-language)
    if (template?.translations) {
      try {
        const templateTranslations = typeof template.translations === 'string'
          ? JSON.parse(template.translations)
          : template.translations as Record<string, Record<string, string>>;
        effectiveTranslations = { ...effectiveTranslations, ...templateTranslations };
      } catch (e) {
        console.error("[multi-node-processor] Error parsing template translations:", e);
      }
    }
    
    if (html) {
      html = renderTranslations(html, contactLanguage, effectiveTranslations);
    }
    if (text) {
      text = renderTranslations(text, contactLanguage, effectiveTranslations);
    }
    subject = renderTranslations(subject, contactLanguage, effectiveTranslations);

    // 2. Inject brand assets ({{ brand.X }} placeholders) - apply to HTML, text, and subject
    // Hero Image Strategy: Check campaign-level settings first
    let heroImageUrl: string | undefined = undefined;
    const heroStrategy = campaign.heroImageStrategy || "global";
    
    // Parse template metadata for hero image fallback (from ZIP import)
    let templateMainImageUrl: string | undefined;
    let templateBrandHeroImages: Record<string, string> | undefined;
    if (template?.metadata) {
      try {
        const metadata = typeof template.metadata === 'string'
          ? JSON.parse(template.metadata)
          : template.metadata as { main_image_url?: string; brand_hero_images?: Record<string, string> };
        templateMainImageUrl = metadata.main_image_url;
        templateBrandHeroImages = metadata.brand_hero_images;
      } catch (e) {
        console.error("[multi-node-processor] Error parsing template metadata:", e);
      }
    }
    
    if (heroStrategy === "per_brand" && brand) {
      // Per-brand mode: campaign overrides > template per-brand map > brand setting > global fallback
      const campaignBrandHeroImages = campaign.brandHeroImages as Record<string, string> | undefined;
      heroImageUrl = campaignBrandHeroImages?.[brand.name] 
        || templateBrandHeroImages?.[brand.name]
        || brand.heroImageUrl 
        || templateMainImageUrl 
        || undefined;
    } else {
      // Global/default mode: campaign override > template per-brand map > brand setting > global fallback
      // Even in "global" mode, check template per-brand hero images so brands get correct images automatically
      const brandSpecificHero = brand ? (templateBrandHeroImages?.[brand.name] || brand.heroImageUrl) : undefined;
      heroImageUrl = campaign.heroImageUrl || brandSpecificHero || templateMainImageUrl || undefined;
    }
    
    if (brand) {
      const brandAssets: BrandAssets = {
        heroImage: heroImageUrl,
        logoUrl: brand.logoUrl || undefined,
        primaryColor: brand.primaryColor || undefined,
        secondaryColor: brand.secondaryColor || undefined,
        ctaColor: brand.ctaColor || undefined,
        footerLogo: brand.footerLogoUrl || undefined,
        brandName: brand.name || undefined,
        ctaUrl: (campaign as any).ctaUrl || brand.websiteUrl || (brand as any).ctaUrl || undefined,
        unsubscribeUrl: unsubscribePageUrl,
      };
      if (html) html = injectBrandAssets(html, brandAssets);
      if (text) text = injectBrandAssets(text, brandAssets);
      subject = injectBrandAssets(subject, brandAssets);
    }

    // 2.5 Inject HTML component blocks ({{ hero_image }}, {{ promo_code_block }}, etc.)
    const htmlComponentCtx: HtmlComponentContext = {
      heroImageUrl: heroImageUrl,
      logoUrl: brand?.logoUrl || undefined,
      footerLogoUrl: brand?.footerLogoUrl || undefined,
      brandName: brand?.name || undefined,
      primaryColor: brand?.primaryColor || undefined,
      secondaryColor: brand?.secondaryColor || undefined,
      ctaColor: brand?.ctaColor || undefined,
      ctaUrl: (campaign as any).ctaUrl || undefined,
      ctaText: (campaign as any).ctaText || undefined,
      promoCode: (campaign as any).promoCode || undefined,
      promoCode2: (campaign as any).promoCode2 || undefined,
    };
    if (html) html = injectHtmlComponents(html, htmlComponentCtx);
    if (text) text = injectHtmlComponents(text, htmlComponentCtx);
    subject = injectHtmlComponents(subject, htmlComponentCtx);

    // 3. Replace standard contact variables (handles both {{var}} and {{ var }} formats)
    for (const [key, value] of Object.entries(variables)) {
      const varName = key.replace(/^\{\{/, '').replace(/\}\}$/, '');
      const pattern = new RegExp(`\\{\\{\\s*${varName}\\s*\\}\\}`, 'g');
      subject = subject.replace(pattern, value);
      html = html.replace(pattern, value);
      text = text.replace(pattern, value);
    }

    // 3b. Safety net: strip any remaining {{ }} placeholders that were not resolved
    const stripOrphanTags = (input: string) => input.replace(/\{\{\s*[^}]+?\s*\}\}/g, '');
    subject = stripOrphanTags(subject);
    html = stripOrphanTags(html);
    text = stripOrphanTags(text);

    // 4. Inject open tracking pixel and click tracking into all links
    if (html) {
      html = injectTracking(html, {
        contactId: contact.id,
        campaignId: campaign.id,
      });
    }

    await storage.updateQueueItem(item.id, { status: "sending", nodeId: node.id });

    if (!ispThrottleManager.acquireConnection(node.id, contact.email)) {
      await storage.updateQueueItem(item.id, { status: "deferred", error: "ISP concurrent connection limit" });
      return { success: false, error: "ISP concurrent connection limit" };
    }

    try {
      const sendResult = await provider.send(
        {
          to: contact.email,
          from: campaign.fromEmail || `noreply@${domain.domain}`,
          fromName: campaign.fromName || undefined,
          replyTo: campaign.replyTo || undefined,
          subject,
          html: html || undefined,
          text: text || undefined,
          headers: {
            "List-Unsubscribe": `<${unsubscribeUrl}>, <mailto:unsubscribe@${domain.domain}?subject=unsubscribe>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "X-Campaign-ID": campaign.id.toString(),
            "X-Contact-ID": contact.id.toString(),
          },
          tags: [campaign.name, `campaign-${campaign.id}`],
        },
        { node, domain }
      );

      if (sendResult.success) {
        await storage.updateQueueItem(item.id, {
          status: "sent",
          sentAt: new Date(),
          providerMessageId: sendResult.messageId,
        });

        await storage.createEvent({
          eventType: "sent",
          contactId: contact.id,
          campaignId: campaign.id,
          nodeId: node.id,
        });

        return { success: true };
      } else {
        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: sendResult.error,
          attempts: (item.attempts || 0) + 1,
        });

        await storage.createEvent({
          eventType: "bounced",
          contactId: contact.id,
          campaignId: campaign.id,
          nodeId: node.id,
        });

        return { success: false, error: sendResult.error };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      await storage.updateQueueItem(item.id, {
        status: "failed",
        error: errorMessage,
        attempts: (item.attempts || 0) + 1,
      });
      return { success: false, error: errorMessage };
    } finally {
      ispThrottleManager.releaseConnection(node.id, contact.email);
    }
  }

  async getProcessingStatus(campaign: Campaign): Promise<{
    totalQueue: number;
    pending: number;
    sent: number;
    failed: number;
    nodeCapacity: NodeStatus[];
    allNodesAtCapacity: boolean;
  }> {
    const nodeIds = campaign.nodeIds || [];
    const nodeStatuses = await this.getNodeStatuses(nodeIds);
    const allNodesAtCapacity = nodeStatuses.every(s => !s.isAvailable);

    return {
      totalQueue: 0, 
      pending: 0,
      sent: 0,
      failed: 0,
      nodeCapacity: nodeStatuses,
      allNodesAtCapacity,
    };
  }

  async deliverFromBrain(
    payload: BrainDeliveryPayload,
    nodeIds: number[],
    domainIds: number[],
    correlationId?: string
  ): Promise<{ success: boolean; error?: string; nodeId?: number; domainId?: number; messageId?: string }> {
    if (nodeIds.length === 0) {
      return { success: false, error: "No sending nodes available" };
    }

    const nodeStatuses = await this.getNodeStatuses(nodeIds);
    const availableStatuses: NodeStatus[] = [];
    for (const s of nodeStatuses) {
      if (isWarmupLocked(s.node.id)) {
        slog.info("warmup_governance_skip", {
          nodeId: s.node.id,
          nodeName: s.node.name,
          recipient: payload.recipientEmail,
          reason: "warmup_locked",
        });
        continue;
      }
      if (!s.isAvailable || s.remaining <= 0) continue;
      if (isNodeBlockedForIsp(s.node.id, payload.recipientEmail)) {
        slog.info("isp_blocked_node_skip", {
          nodeId: s.node.id,
          nodeName: s.node.name,
          recipient: payload.recipientEmail,
          isp: getRecipientIspGroup(payload.recipientEmail),
          reason: "Node IP blocked at this ISP",
        });
        continue;
      }
      const nodeIspCheck = ispThrottleManager.canSendToIsp(s.node.id, payload.recipientEmail, !!s.node.warmupEnabled, s.node.warmupDay || 0);
      if (!nodeIspCheck.allowed) continue;
      availableStatuses.push(s);
    }

    if (availableStatuses.length === 0) {
      return { success: false, error: "All nodes at capacity or ISP-throttled" };
    }

    const hasWarmupNodes = availableStatuses.some(s => s.node.warmupEnabled && (s.node.warmupDay || 1) <= 14);
    let selectedStatus: NodeStatus;

    if (payload.preferredNodeType) {
      selectedStatus = availableStatuses.find(s => s.node.type === payload.preferredNodeType) || availableStatuses[0];
    } else if (hasWarmupNodes && payload.engagementScore !== undefined && payload.engagementScore > 0) {
      const warmupNodes = availableStatuses.filter(s => s.node.warmupEnabled && s.node.type === "smtp");
      const isGmail = isGmailRecipient(payload.recipientEmail);

      if (warmupNodes.length > 0 && isGmail) {
        const vpsWithQuota = warmupNodes.find(s => getGmailWarmupCount(s.node.id) < VPS_GMAIL_WARMUP_LIMIT);
        if (vpsWithQuota) {
          selectedStatus = vpsWithQuota;
          slog.info("warmup_gmail_priority", {
            nodeId: vpsWithQuota.node.id,
            recipient: payload.recipientEmail,
            engagementScore: payload.engagementScore,
            gmailCount: getGmailWarmupCount(vpsWithQuota.node.id),
          });
        } else {
          const nonVps = availableStatuses.filter(s => s.node.type !== "smtp");
          selectedStatus = nonVps.length > 0 ? nonVps[0] : availableStatuses[0];
        }
      } else if (warmupNodes.length > 0) {
        const warmupRR = warmupNodes[this.nodeIndex % warmupNodes.length];
        this.nodeIndex++;
        selectedStatus = warmupRR;
        slog.info("warmup_engagement_routing", {
          nodeId: warmupRR.node.id,
          recipient: payload.recipientEmail,
          engagementScore: payload.engagementScore,
        });
      } else {
        selectedStatus = this.selectPriorityNode(availableStatuses, [], payload.recipientEmail) || availableStatuses[0];
      }
    } else {
      selectedStatus = this.selectPriorityNode(availableStatuses, [], payload.recipientEmail) || availableStatuses[0];
    }

    const node = selectedStatus.node;

    let domain: SendingDomain | null = null;
    if (domainIds.length > 0) {
      const allCandidates: SendingDomain[] = [];
      for (const dId of domainIds) {
        const d = await storage.getDomain(dId);
        if (d) allCandidates.push(d);
      }

      const candidateDomains = allCandidates.filter(d => {
        const hardLimit = d.hardDailyLimit || 999999;
        const sentToday = d.sentToday || 0;
        if (sentToday >= hardLimit) {
          slog.warn("domain_warmup_capacity_exhausted", {
            domain: d.domain,
            domainId: d.id,
            sentToday,
            hardDailyLimit: hardLimit,
          });
          return false;
        }
        return true;
      });

      if (candidateDomains.length === 0 && allCandidates.length > 0) {
        slog.warn("all_domains_at_capacity", {
          totalDomains: allCandidates.length,
          domains: allCandidates.map(d => ({ domain: d.domain, sentToday: d.sentToday || 0, hardLimit: d.hardDailyLimit || 0 })),
        });
      }

      if (candidateDomains.length > 0) {
        const selected = candidateDomains[this.brainDomainIndex % candidateDomains.length];
        this.brainDomainIndex++;
        domain = selected;
        slog.info("brain_domain_rotation", {
          selectedDomain: domain.domain,
          domainId: domain.id,
          domainIndex: (this.brainDomainIndex - 1) % candidateDomains.length,
          totalDomains: candidateDomains.length,
          sentToday: domain.sentToday || 0,
          hardDailyLimit: domain.hardDailyLimit || 0,
        });
      }
    }
    if (!domain) {
      return { success: false, error: "No sending domain available" };
    }

    const provider = getProvider(node);
    if (!provider) {
      return { success: false, error: `Unknown provider type: ${node.type}` };
    }

    if (!ispThrottleManager.acquireConnection(node.id, payload.recipientEmail)) {
      return { success: false, error: "ISP concurrent connection limit reached" };
    }

    try {
      let html = payload.renderedHtml;
      if (html) {
        html = injectTracking(html, {
          contactId: payload.contactId,
          campaignId: payload.campaignId,
        });
      }

      const sendStartMs = Date.now();
      const rotatedFrom = domain
        ? payload.fromEmail.replace(/@[^@]+$/, `@${domain.domain}`)
        : payload.fromEmail;
      const sendResult = await provider.send(
        {
          to: payload.recipientEmail,
          from: rotatedFrom,
          fromName: payload.fromName || undefined,
          replyTo: payload.replyTo || undefined,
          subject: payload.renderedSubject,
          html: html || undefined,
          text: payload.renderedText || undefined,
          headers: {
            "List-Unsubscribe": `<${payload.unsubscribeUrl}>${payload.unsubscribeMailto ? `, <${payload.unsubscribeMailto}>` : ''}`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "X-Campaign-ID": payload.campaignId.toString(),
            "X-Contact-ID": payload.contactId.toString(),
            ...(correlationId ? { "X-Correlation-ID": correlationId } : {}),
            ...(payload.metadata || {}),
          },
          tags: [`campaign-${payload.campaignId}`],
        },
        { node, domain }
      );
      const responseTimeMs = Date.now() - sendStartMs;
      const corrTag = correlationId ? `[corr:${correlationId}]` : "";

      if (sendResult.success) {
        ispThrottleManager.recordSend(node.id, payload.recipientEmail);
        const brainNodeUpdates: Record<string, any> = {
          sentToday: (node.sentToday || 0) + 1,
          sentThisHour: (node.sentThisHour || 0) + 1,
        };
        if (node.warmupEnabled) {
          brainNodeUpdates.warmupTotalSent = (node.warmupTotalSent || 0) + 1;
        }
        await storage.updateNode(node.id, brainNodeUpdates);

        try {
          await storage.updateDomain(domain.id, { sentToday: (domain.sentToday || 0) + 1 });
        } catch (domainUpdateErr) {
          slog.warn("domain_sent_today_update_failed", {
            domainId: domain.id,
            domain: domain.domain,
            error: domainUpdateErr instanceof Error ? domainUpdateErr.message : String(domainUpdateErr),
          });
        }

        if (node.warmupEnabled) {
          const newSentToday = (node.sentToday || 0) + 1;
          const warmupDay = node.warmupDay || 1;
          const warmupLimit = getWarmupDailyLimit(warmupDay);
          if (newSentToday >= warmupLimit && !isWarmupLocked(node.id)) {
            setWarmupLock(node.id, warmupLimit, newSentToday, warmupDay);
          }
        }

        if (node.type === "smtp" && isGmailRecipient(payload.recipientEmail)) {
          incrementGmailWarmupCount(node.id);
        }
        if (coldStartBaseline.isBaselineActive(node.id)) {
          coldStartBaseline.recordSend(node.id, payload.recipientEmail, responseTimeMs);
        }
        slog.info("smtp_delivered", {
          correlationId,
          recipient: payload.recipientEmail,
          nodeId: node.id,
          nodeName: node.name,
          provider: node.type,
          durationMs: responseTimeMs,
          messageId: sendResult.messageId || undefined,
          isp: ispThrottleManager.getIspForEmail(payload.recipientEmail),
        });
        telemetryCollector.recordSend(node.id, node.type, payload.recipientEmail, responseTimeMs, correlationId);
        return { success: true, nodeId: node.id, domainId: domain.id, messageId: sendResult.messageId };
      } else {
        slog.error("smtp_failed", {
          correlationId,
          recipient: payload.recipientEmail,
          nodeId: node.id,
          nodeName: node.name,
          provider: node.type,
          error: sendResult.error || "Unknown",
          isp: ispThrottleManager.getIspForEmail(payload.recipientEmail),
        });
        telemetryCollector.recordError("smtp-send", sendResult.error || "Unknown", node.id, correlationId, payload.recipientEmail);
        const classification = bounceClassifier.recordBounce(payload.recipientEmail, sendResult.error || "Unknown", node.id);
        nodeHealthMonitor.recordConnectionError(node.id, sendResult.error || "Unknown");
        if (ispThrottleManager.isThrottleError(sendResult.error || "")) {
          ispThrottleManager.recordThrottle(node.id, payload.recipientEmail, classification.code, sendResult.error || "");
          if (coldStartBaseline.isBaselineActive(node.id)) {
            coldStartBaseline.recordThrottle(node.id, payload.recipientEmail);
          }
        }
        if (coldStartBaseline.isBaselineActive(node.id)) {
          coldStartBaseline.recordBounce(node.id, payload.recipientEmail);
        }
        if (isGreylistResponse(sendResult.error || "")) {
          const greylistCooloffUntil = new Date(Date.now() + GREYLIST_COOLOFF_DURATION_MS);
          await storage.updateNode(node.id, { cooloffUntil: greylistCooloffUntil });
          slog.warn("greylisted_ip_paused", {
            correlationId,
            recipient: payload.recipientEmail,
            nodeId: node.id,
            nodeName: node.name,
            error: sendResult.error || "Unknown",
            pauseHours: 4,
            cooloffUntil: greylistCooloffUntil.toISOString(),
          });
        } else if (classification.shouldCooloffNode) {
          await this.putNodeInCooloff(node.id);
        }
        return { success: false, error: sendResult.error, nodeId: node.id };
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error";
      nodeHealthMonitor.recordConnectionError(node.id, errorMsg);
      if (coldStartBaseline.isBaselineActive(node.id)) {
        coldStartBaseline.recordConnectionError(node.id);
      }
      return { success: false, error: errorMsg, nodeId: node.id };
    } finally {
      ispThrottleManager.releaseConnection(node.id, payload.recipientEmail);
    }
  }

  async deliverBatchFromBrain(
    batch: BrainBatchPayload,
    nodeIds: number[],
    domainIds: number[]
  ): Promise<{ total: number; successful: number; failed: number; results: Array<{ email: string; success: boolean; error?: string; nodeId?: number }>; processingTimeMs: number; throughputPerSecond: number }> {
    const startTime = Date.now();
    const sorted = [...batch.emails].sort((a, b) => (b.engagementScore || 0) - (a.engagementScore || 0));

    const maxConcurrent = Math.min(batch.maxConcurrent || 10, 50);
    const results: Array<{ email: string; success: boolean; error?: string; nodeId?: number }> = [];
    let successful = 0;
    let failed = 0;

    const ispBuckets: Map<string, BrainDeliveryPayload[]> = new Map();
    for (const payload of sorted) {
      const isp = ispThrottleManager.getIspForEmail(payload.recipientEmail);
      if (!ispBuckets.has(isp)) ispBuckets.set(isp, []);
      ispBuckets.get(isp)!.push(payload);
    }

    const allPayloads: BrainDeliveryPayload[] = [];
    const bucketArrays = Array.from(ispBuckets.values());
    let maxLen = 0;
    for (const b of bucketArrays) maxLen = Math.max(maxLen, b.length);
    for (let i = 0; i < maxLen; i++) {
      for (const bucket of bucketArrays) {
        if (i < bucket.length) allPayloads.push(bucket[i]);
      }
    }

    let activeCount = 0;
    let index = 0;

    const processOne = async (payload: BrainDeliveryPayload): Promise<void> => {
      try {
        const result = await this.deliverFromBrain(payload, nodeIds, domainIds);
        results.push({ email: payload.recipientEmail, ...result });
        if (result.success) successful++;
        else failed++;
      } catch (error) {
        failed++;
        results.push({ email: payload.recipientEmail, success: false, error: error instanceof Error ? error.message : "Unknown" });
      }
      const delay = getRandomizedDelay();
      await sleep(delay);
    };

    await new Promise<void>((resolve) => {
      const drain = () => {
        while (activeCount < maxConcurrent && index < allPayloads.length) {
          activeCount++;
          const payload = allPayloads[index++];
          processOne(payload).then(() => {
            activeCount--;
            if (index >= allPayloads.length && activeCount === 0) {
              resolve();
            } else {
              drain();
            }
          });
        }
        if (allPayloads.length === 0 || (index >= allPayloads.length && activeCount === 0)) {
          resolve();
        }
      };
      drain();
    });

    const processingTimeMs = Date.now() - startTime;
    const throughputPerSecond = processingTimeMs > 0 ? Math.round((results.length / processingTimeMs) * 1000 * 100) / 100 : 0;

    slog.info("batch_complete", {
      total: results.length,
      successful,
      failed,
      durationMs: processingTimeMs,
      throughputPerSecond,
      maxConcurrent,
    });

    return { total: sorted.length, successful, failed, results, processingTimeMs, throughputPerSecond };
  }
}

export const multiNodeProcessor = new MultiNodeProcessor();
