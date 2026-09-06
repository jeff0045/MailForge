import { storage } from "../storage";
import { isContactEligibleForCampaign } from "../utils/campaign-contact-eligibility";
import { getProvider } from "../providers";
import type { Node, SendingDomain, Campaign, SendQueue, NodeRoutingConfig } from "@shared/schema";
import { getWarmupDailyLimit, getWarmupStepFromTotalSent } from "@shared/schema";
import { injectTracking, rewriteUnsubscribeHost, computeFinalHtmlSha256 } from "./email-tracking";
// Unsub-fix 2026-07-23: hoisted static import (hot path — see
// test-no-dynamic-imports-in-hotpath.ts pattern). Used to mint MailForge's
// own tokenized unsubscribe URLs for Brain-path sends.
import { generateUnsubscribeToken } from "../utils/unsubscribe-token";
// B-AUDIT-2026-05-22 (round 3): hoisted from the per-recipient batch loop
// (~L1395) and the per-recipient header-build path (~L2533). Both were
// `await import(...)` inside hot paths that fire once per email.
import { finalizeDelivered } from "./dispatch-finalizer";
// B-PROMO 2026-05-22: per-recipient sent feed (fire-and-forget).
import { recordPromotionSendAsync } from "./promotion-recorder";
import { generateSubject } from "./subject-generator";
import { resolveContactLanguage, renderTranslations, injectBrandAssets, injectHtmlComponents, type BrandAssets, type HtmlComponentContext } from "./localization";
import { ispThrottleManager } from "./isp-throttle-manager";
import { bounceClassifier } from "./bounce-classifier";
import { nodeHealthMonitor } from "./node-health-monitor";
import { coldStartBaseline } from "./cold-start-baseline";
import { telemetryCollector } from "./telemetry-collector";
import { recordProviderSend, recordProviderFail, recordProviderBounce, recordProviderDelivery, getOptimalProviderWeights } from "./provider-roi-optimizer";
import { getNodePerformanceWeight, ensureSynced as ensureNodePerfSynced } from "./node-performance-scorer";
import { createLogger } from "../utils/structured-logger";
import { SOFT_BOUNCE_ESCALATION_THRESHOLD } from "../utils/bounce-thresholds";
import { isCampaignSendable, NON_SENDABLE_CAMPAIGN_STATES } from "../utils/campaign-status";

const slog = createLogger("multi-node-processor");

// Wave E (2026-05-04) — dispatch-time recheck cadence. Fresh getCampaign()
// is called every N items inside the per-batch loop so an operator pause
// mid-batch is honored within at most this many items, not at end-of-batch.
// 25 keeps the DB roundtrip rate trivial (e.g. for batch=500 → 20 extra
// reads, negligible vs. the per-item provider call) while bounding the
// pause-honor latency to well under a second at typical send rates.
const DISPATCH_STATUS_RECHECK_EVERY = 25;

// Tiny TTL cache for campaign names — used by subject hardening to avoid
// hammering the DB once per recipient when the same campaign blasts thousands
// of messages. ~60s TTL is well within a single send burst but short enough
// that a renamed campaign reflects quickly.
const _campaignNameCache = new Map<number, { name: string | null; expiresAt: number }>();
const CAMPAIGN_NAME_TTL_MS = 60_000;
async function getCachedCampaignName(campaignId: number): Promise<string | null> {
  const now = Date.now();
  const hit = _campaignNameCache.get(campaignId);
  if (hit && hit.expiresAt > now) return hit.name;
  try {
    const c = await storage.getCampaign(campaignId);
    const name = c?.name ?? null;
    _campaignNameCache.set(campaignId, { name, expiresAt: now + CAMPAIGN_NAME_TTL_MS });
    // Defensive eviction so the map can never grow unbounded under runaway IDs.
    if (_campaignNameCache.size > 5000) {
      const firstKey = _campaignNameCache.keys().next().value;
      if (firstKey !== undefined) _campaignNameCache.delete(firstKey);
    }
    return name;
  } catch {
    return null;
  }
}

// G9 (2026-05-08) — TZ-aware OVH preference. When a recipient's local hour
// falls in the prime engagement window (default 9-11am their TZ) AND the
// candidate node pool contains BOTH smtp (OVH) and API providers AND the
// recipient already passed the engagement gate, narrow availableStatuses
// to smtp-only. This is a *soft* preference: if no smtp candidate survives
// or recipient TZ unknown, the original pool is preserved. Rollout pattern
// matches brain-payload-consistency / queue-expiry-sweeper:
//   OVH_TZ_PRIME_BOOST_ENABLED=false (default — feature off entirely)
//   OVH_TZ_PRIME_BOOST_DRY_RUN=true  (default when enabled — log only)
//   OVH_TZ_PRIME_HOUR_START=9, OVH_TZ_PRIME_HOUR_END=11
const TZ_OVH_PREF_ENABLED = process.env.OVH_TZ_PRIME_BOOST_ENABLED === "true";
const TZ_OVH_PREF_DRY_RUN = process.env.OVH_TZ_PRIME_BOOST_DRY_RUN !== "false";
const TZ_PRIME_HOUR_START = parseInt(process.env.OVH_TZ_PRIME_HOUR_START || "9", 10);
const TZ_PRIME_HOUR_END = parseInt(process.env.OVH_TZ_PRIME_HOUR_END || "11", 10);

// API engaged-comparison sampling (2026-06).
//   Problem: the default route sends ENGAGED recipients to SMTP and COLD/Gmail
//   mail to the API providers (SES/Mailgun). That is exactly backwards for the
//   API nodes' reputation — SES suspends an ACCOUNT at 0.1% complaints, and
//   feeding it the coldest segment is what tripped + latched both API nodes.
//   To get a fair like-for-like provider comparison WITHOUT re-tripping, route
//   a tunable share of the CLEAN ENGAGED segment to the API providers and keep
//   cold/Gmail mail off them entirely.
//   OVH_API_ENGAGED_COMPARISON_SHARE = fraction (0..1) of ENGAGED recipients
//   sent to API providers. Default 0 = OFF = zero behavior change.
const API_ENGAGED_COMPARISON_SHARE = (() => {
  const v = parseFloat(process.env.OVH_API_ENGAGED_COMPARISON_SHARE || "0");
  return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0;
})();

const _contactTzCache = new Map<number, { tz: string | null; expiresAt: number }>();
const CONTACT_TZ_TTL_MS = 5 * 60 * 1000;
async function getContactTimezone(contactId: number): Promise<string | null> {
  const now = Date.now();
  const hit = _contactTzCache.get(contactId);
  if (hit && hit.expiresAt > now) return hit.tz;
  try {
    const { pool: dbPool } = await import("../db");
    const r = await dbPool.query<{ timezone: string | null }>(
      `SELECT timezone FROM contacts WHERE id = $1 LIMIT 1`,
      [contactId]
    );
    const tz = r.rows[0]?.timezone || null;
    _contactTzCache.set(contactId, { tz, expiresAt: now + CONTACT_TZ_TTL_MS });
    if (_contactTzCache.size > 10000) {
      const firstKey = _contactTzCache.keys().next().value;
      if (firstKey !== undefined) _contactTzCache.delete(firstKey);
    }
    return tz;
  } catch {
    return null;
  }
}

function getLocalHourInTz(tz: string): number | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: tz });
    // Intl returns "0" through "23" — but in en-US with hour12:false it can return "24" for midnight; normalize.
    const raw = fmt.format(new Date());
    const h = parseInt(raw, 10);
    if (!Number.isFinite(h)) return null;
    return h === 24 ? 0 : h;
  } catch {
    return null;
  }
}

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

// SES-Rejected Domains: tracks domains that SES has rejected as unverified identities.
// Self-healing: domains are excluded from SES sends after rejection, preventing repeated failures.
const sesRejectedDomains: Set<string> = new Set();

export function markDomainSesRejected(domain: string): void {
  sesRejectedDomains.add(domain.toLowerCase());
  slog.warn("ses_domain_rejected", { domain, totalRejected: sesRejectedDomains.size });
}

export function clearDomainSesRejected(domain: string): void {
  sesRejectedDomains.delete(domain.toLowerCase());
  slog.info("ses_domain_cleared", { domain });
}

export function getSesRejectedDomains(): string[] {
  return Array.from(sesRejectedDomains);
}

function isDomainSesCompatible(domain: string): boolean {
  return !sesRejectedDomains.has(domain.toLowerCase());
}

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

// Node 7 ISP blocks removed — blocks are now managed via API (/api/nodes/:id/isp-block)
// Previously hardcoded: blockNodeForIsp(7, "outlook/icloud/gmx") for Spamhaus cached listing
// Re-apply via API if Node 7's IP is still listed at specific ISPs.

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

// Periodic cleanup for in-memory maps to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of hourlyCounters) {
    if (now >= val.resetAt) hourlyCounters.delete(key);
  }
  for (const [key, val] of gmailWarmupCounters) {
    if (now >= val.resetAt) gmailWarmupCounters.delete(key);
  }
  for (const [nodeId, lock] of warmupLockedNodes) {
    if (now >= lock.resetAt) warmupLockedNodes.delete(nodeId);
  }
}, 5 * 60 * 1000);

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

// Audit fix H10 (2026-05-21): the in-memory failover audit ring previously
// stored the raw recipient email (PII) and slog.warn also emitted it.
// `maskEmailForAudit` returns "f***@example.com" — keeps the domain (which is
// the actionable failover signal: which ISPs are bouncing) while reducing the
// blast radius of a heap dump or log leak. Regression:
// script/test-batch1-security-hardening.ts [FAILOVER-AUDIT-EMAIL-MASKED].
function maskEmailForAudit(email: string): string {
  if (typeof email !== "string") return "[invalid]";
  const at = email.indexOf("@");
  if (at < 1 || at === email.length - 1) return "[malformed]";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const head = local.charAt(0);
  return `${head}***@${domain}`;
}

const failoverAuditLog: FailoverEvent[] = [];

function isGmailRecipient(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase();
  return GMAIL_DOMAINS.includes(domain);
}

const SMTP_HOURLY_LIMIT_BASE = 30;
const SMTP_HOURLY_LIMIT_MATURE = 120;
const smtpHourlySends: Map<number, { count: number; resetAt: number }> = new Map();

function getSmtpHourlyLimit(node?: { warmupDay?: number | null; warmupEnabled?: boolean | null; sentToday?: number | null; dailySendLimit?: number | null }): number {
  if (!node) return SMTP_HOURLY_LIMIT_BASE;
  if (node.warmupEnabled && !node.warmupDay) return SMTP_HOURLY_LIMIT_BASE;
  if (!node.warmupDay && !node.warmupEnabled) return SMTP_HOURLY_LIMIT_MATURE;
  const day = node.warmupDay ?? 0;
  if (day >= 45) return SMTP_HOURLY_LIMIT_MATURE;
  if (day >= 30) return 90;
  if (day >= 15) return 60;
  return SMTP_HOURLY_LIMIT_BASE;
}

function getSmtpHourlySendCount(nodeId: number): number {
  const counter = smtpHourlySends.get(nodeId);
  if (!counter || Date.now() >= counter.resetAt) {
    smtpHourlySends.delete(nodeId);
    return 0;
  }
  return counter.count;
}

function incrementSmtpHourlySend(nodeId: number): void {
  const now = Date.now();
  const resetAt = now + 3600_000;
  const counter = smtpHourlySends.get(nodeId);
  if (!counter || now >= counter.resetAt) {
    smtpHourlySends.set(nodeId, { count: 1, resetAt });
  } else {
    counter.count++;
  }
}

function isSmtpHourlyLimitReached(nodeId: number, node?: { warmupDay?: number | null }): boolean {
  return getSmtpHourlySendCount(nodeId) >= getSmtpHourlyLimit(node);
}

// T-OVH-20: window per spec — opened ≥1 in 30d OR clicked ≥1 in 90d (clicks
// are a stronger signal so they get a longer memory). Env-overridable for
// safe rollback; setting either to a smaller number only TIGHTENS the gate.
// `OVH_ENGAGEMENT_FILTER_BOTS=true` (default) excludes opens flagged
// `meta.isBot=true` — bot-pre-fetch opens (Apple MPP, Google image proxy
// pre-warm, security scanners) inflate engagement and would otherwise let
// genuinely cold contacts get routed via OVH, which is the failure mode
// this gate exists to prevent.
const ENGAGEMENT_OPEN_DAYS = (() => {
  const v = parseInt(process.env.OVH_ENGAGEMENT_OPEN_DAYS || "30", 10);
  return Number.isFinite(v) && v > 0 && v <= 365 ? v : 30;
})();
const ENGAGEMENT_CLICK_DAYS = (() => {
  const v = parseInt(process.env.OVH_ENGAGEMENT_CLICK_DAYS || "90", 10);
  return Number.isFinite(v) && v > 0 && v <= 365 ? v : 90;
})();
const ENGAGEMENT_FILTER_BOTS = (process.env.OVH_ENGAGEMENT_FILTER_BOTS || "true").toLowerCase() !== "false";

const engagementCache: Map<number, { engaged: boolean; checkedAt: number }> = new Map();
const ENGAGEMENT_CACHE_TTL = 300_000;

async function hasRecentEngagement(contactId: number): Promise<boolean> {
  const cached = engagementCache.get(contactId);
  if (cached && Date.now() - cached.checkedAt < ENGAGEMENT_CACHE_TTL) {
    const { recordEngagementOutcome } = await import("../utils/engagement-stats");
    recordEngagementOutcome("cache_hits");
    return cached.engaged;
  }
  try {
    const { pool: dbPool } = await import("../db");
    const { recordEngagementOutcome } = await import("../utils/engagement-stats");
    recordEngagementOutcome("db_lookups");
    // OR across two index range scans on idx_events_contact_type_timestamp
    // (contact_id, event_type, timestamp) — Postgres planner will BitmapOr
    // the two branches. The bot filter only applies to opens; clicks are
    // intentionally trusted (a click is a real human action — pre-fetchers
    // don't follow links — and we already strip bot clicks at ingest).
    const botFilter = ENGAGEMENT_FILTER_BOTS
      ? `AND (meta->>'isBot' IS NULL OR meta->>'isBot' = 'false')`
      : "";
    const result = await dbPool.query(
      `SELECT 1 FROM events
       WHERE contact_id = $1
         AND (
           (event_type = 'opened'  AND timestamp >= NOW() - INTERVAL '${ENGAGEMENT_OPEN_DAYS} days' ${botFilter})
           OR
           (event_type = 'clicked' AND timestamp >= NOW() - INTERVAL '${ENGAGEMENT_CLICK_DAYS} days')
         )
       LIMIT 1`,
      [contactId]
    );
    const engaged = (result.rows?.length || 0) > 0;
    engagementCache.set(contactId, { engaged, checkedAt: Date.now() });
    if (engagementCache.size > 50000) {
      const entries = [...engagementCache.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt);
      for (let i = 0; i < 10000; i++) engagementCache.delete(entries[i][0]);
    }
    return engaged;
  } catch {
    return false;
  }
}

function getGmailWarmupCount(nodeId: number): number {
  const counter = gmailWarmupCounters.get(nodeId);
  const now = Date.now();
  
  if (!counter || now >= counter.resetAt) {
    gmailWarmupCounters.delete(nodeId);
    return 0;
  }
  return counter.count;
}

function incrementGmailWarmupCount(nodeId: number): void {
  const now = Date.now();
  const todayUTC = new Date();
  const dayEnd = Date.UTC(todayUTC.getUTCFullYear(), todayUTC.getUTCMonth(), todayUTC.getUTCDate(), 23, 59, 59, 999);
  const counter = gmailWarmupCounters.get(nodeId);
  
  if (!counter || now >= counter.resetAt) {
    gmailWarmupCounters.set(nodeId, { count: 1, resetAt: dayEnd });
  } else {
    counter.count++;
  }
}


function logFailoverEvent(event: FailoverEvent): void {
  // Audit fix H10: store the masked form in the ring so heap dumps + the
  // /api/admin/failover-audit accessor never leak raw recipient PII.
  const masked: FailoverEvent = { ...event, recipientEmail: maskEmailForAudit(event.recipientEmail) };
  failoverAuditLog.push(masked);
  if (failoverAuditLog.length > 1000) {
    failoverAuditLog.shift();
  }
  slog.warn("failover", {
    campaignId: event.campaignId,
    queueItemId: event.queueItemId,
    recipient: masked.recipientEmail,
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
  private domainRepCache: Map<string, { openRate: number; bounceRate: number; fetchedAt: number }> = new Map();
  private domainRepCacheMaxAge = 30 * 60 * 1000;

  private selectBestDomain(candidates: SendingDomain[], recipientIsp: string): SendingDomain | null {
    if (candidates.length <= 1) return candidates[0] || null;

    const now = Date.now();
    const scored: { domain: SendingDomain; score: number }[] = [];

    for (const d of candidates) {
      const cacheKey = `${d.id}:${recipientIsp}`;
      const cached = this.domainRepCache.get(cacheKey);
      if (!cached || now - cached.fetchedAt > this.domainRepCacheMaxAge) {
        scored.push({ domain: d, score: 0 });
        continue;
      }
      let score = cached.openRate * 100;
      score -= cached.bounceRate * 200;
      const utilization = (d.sentToday || 0) / Math.max(d.hardDailyLimit || 999999, 1);
      score -= utilization * 20;
      scored.push({ domain: d, score });
    }

    const hasScores = scored.some(s => s.score !== 0);
    if (!hasScores) return null;

    scored.sort((a, b) => b.score - a.score);

    const topScore = scored[0].score;
    const topTier = scored.filter(s => s.score >= topScore - 5);
    return topTier[Math.floor(Math.random() * topTier.length)].domain;
  }

  async refreshDomainReputation(domainIds: number[]): Promise<void> {
    try {
      const { pool: dbPool } = await import("../db");
      for (const domainId of domainIds) {
        for (const isp of ["gmail", "outlook", "yahoo", "other"]) {
          const ispFilter = isp === "gmail" ? "gmail.com" :
                           isp === "outlook" ? "hotmail.com" :
                           isp === "yahoo" ? "yahoo.com" : "%";
          const result = await dbPool.query(`
            SELECT 
              COUNT(*) FILTER (WHERE sq.status IN ('sent','delivered')) as sent,
              COUNT(*) FILTER (WHERE e.event_type = 'opened') as opens,
              COUNT(*) FILTER (WHERE e.event_type = 'bounced') as bounces
            FROM send_queue sq
            LEFT JOIN contacts c ON c.id = sq.contact_id
            LEFT JOIN events e ON e.send_queue_id = sq.id AND e.event_type IN ('opened', 'bounced')
            WHERE sq.sending_domain_id = $1
              AND sq.created_at >= NOW() - INTERVAL '7 days'
              AND ($2 = '%' OR c.email LIKE '%@' || $2)
            LIMIT 1
          `, [domainId, ispFilter]);

          const row = result.rows[0];
          const sent = parseInt(row?.sent || "0", 10);
          const opens = parseInt(row?.opens || "0", 10);
          const bounces = parseInt(row?.bounces || "0", 10);
          if (sent > 10) {
            this.domainRepCache.set(`${domainId}:${isp}`, {
              openRate: sent > 0 ? opens / sent : 0,
              bounceRate: sent > 0 ? bounces / sent : 0,
              fetchedAt: Date.now(),
            });
          }
        }
      }
    } catch (err) {
      slog.warn("domain_reputation_refresh_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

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
      const newHourlyLimit = Math.max(10, Math.ceil(newDailyLimit / 12));
      await storage.updateNode(node.id, { warmupDay: correctStep, maxPerDay: newDailyLimit, maxPerHour: newHourlyLimit });
      console.log(`[Warmup] Node ${node.name} advanced to step ${correctStep} (total sent: ${totalSent}, new daily limit: ${newDailyLimit}, new hourly limit: ${newHourlyLimit})`);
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

    if (isGmail) {
      const nonSmtp = sorted.filter(s => s.node.type !== "smtp");
      if (nonSmtp.length > 0) {
        return nonSmtp[0];
      }
      slog.warn("gmail_no_api_nodes", { reason: "No non-SMTP nodes available for Gmail recipient — blocking send to protect reputation" });
      return null;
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

    if (warmupNodes.length > 0) {
      if (isGmailRecipient(recipientEmail)) {
        slog.info("gmail_warmup_skip", { recipientEmail: recipientEmail.substring(0, 3) + "***", reason: "Gmail recipients hard-blocked from SMTP warmup nodes" });
      } else {
        // Non-Gmail: performance-weighted selection among warmup nodes
        if (warmupNodes.length === 1) return warmupNodes[0];
        const totalPerfWeight = warmupNodes.reduce((sum, s) => {
          const pw = getNodePerformanceWeight(s.node.id);
          return sum + Math.max(1, pw) * Math.min(s.remaining, 100);
        }, 0);
        let roll = Math.random() * totalPerfWeight;
        for (const s of warmupNodes) {
          const pw = getNodePerformanceWeight(s.node.id);
          roll -= Math.max(1, pw) * Math.min(s.remaining, 100);
          if (roll <= 0) return s;
        }
        return warmupNodes[0];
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

    // Fallback: use any available node (but enforce Gmail hard block)
    if (isGmailRecipient(recipientEmail)) {
      const nonSmtpFallback = available.filter(s => s.node.type !== "smtp");
      if (nonSmtpFallback.length > 0) {
        console.log(`[overflow] Gmail fallback to non-SMTP: ${nonSmtpFallback[0].node.name}`);
        return nonSmtpFallback[0];
      }
      slog.warn("gmail_overflow_blocked", { reason: "No non-SMTP nodes available for Gmail recipient in overflow fallback" });
      return null;
    }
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

      // Then, select node within bucket using performance-adjusted weights
      if (selectedBucket.length === 1) return selectedBucket[0];
      
      const bucketTotalWeight = selectedBucket.reduce((sum, s) => {
        const config = nodeConfig.find(c => c.nodeId === s.node.id);
        const configWeight = config?.weight || 10;
        const perfWeight = getNodePerformanceWeight(s.node.id);
        return sum + Math.max(1, Math.round((configWeight / 10) * perfWeight));
      }, 0);

      random = Math.random() * bucketTotalWeight;
      for (const s of selectedBucket) {
        const config = nodeConfig.find(c => c.nodeId === s.node.id);
        const configWeight = config?.weight || 10;
        const perfWeight = getNodePerformanceWeight(s.node.id);
        const effectiveWeight = Math.max(1, Math.round((configWeight / 10) * perfWeight));
        random -= effectiveWeight;
        if (random <= 0) return s;
      }
      return selectedBucket[0];
    }

    // No provider weights - use performance-adjusted node-level weighting
    const totalWeight = available.reduce((sum, s) => {
      const config = nodeConfig.find(c => c.nodeId === s.node.id);
      const configWeight = config?.weight || 10;
      const perfWeight = getNodePerformanceWeight(s.node.id);
      return sum + Math.max(1, Math.round((configWeight / 10) * perfWeight));
    }, 0);

    if (totalWeight === 0) return available[0];

    let random = Math.random() * totalWeight;
    for (const status of available) {
      const config = nodeConfig.find(c => c.nodeId === status.node.id);
      const configWeight = config?.weight || 10;
      const perfWeight = getNodePerformanceWeight(status.node.id);
      const effectiveWeight = Math.max(1, Math.round((configWeight / 10) * perfWeight));
      random -= effectiveWeight;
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
   * Priority: max(warmup-based limit, manual operator override).
   * - Nodes in warmup: effective hourly limit is the HIGHER of the warmup
   *   schedule's hourly target and the operator's manual limit. This matches
   *   the daily-limit policy in routeAndScore (commit 81609fa: "Prioritize
   *   manual sending limits over warmup schedules") so an operator can
   *   accelerate warmup if they explicitly choose to.
   * - Nodes not in warmup: use the manual limit as-is.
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
  ): Promise<ProcessingResult & { engagementPaused?: boolean; engagementReason?: string; dispatchAbortReason?: "campaign_not_sendable" | "engagement_guard" }> {
    const result: ProcessingResult & { engagementPaused?: boolean; engagementReason?: string; dispatchAbortReason?: "campaign_not_sendable" | "engagement_guard" } = {
      processed: 0,
      successful: 0,
      failed: 0,
      skippedWarmup: 0,
      nodeResults: {},
    };

    // Wave E (2026-05-04) — dispatch-time campaign-status gate. The caller
    // (`auto-sender.processAllSendingCampaigns` filters by status='sending';
    // `/api/campaigns/:id/process` checks status before invoking) may have a
    // stale view if an operator pauses between filter and execution. Refetch
    // the canonical status from the DB once at function entry. If the campaign
    // is no longer sendable we bail with `engagementPaused`-style result so
    // existing call sites can route the response through the same display
    // path without changes. Items already enqueued stay queued; the storage
    // gates already prevent NEW non-sendable rows from being created.
    if (campaign.id != null) {
      const fresh = await storage.getCampaign(campaign.id);
      const freshStatus = fresh?.status || campaign.status || "unknown";
      if (!isCampaignSendable(freshStatus)) {
        slog.info("dispatch_skipped_campaign_not_sendable", {
          campaignId: campaign.id,
          freshStatus,
          callerStatus: campaign.status,
        });
        result.engagementPaused = true;
        result.engagementReason = `Campaign status='${freshStatus}' is non-sendable; dispatch aborted`;
        result.dispatchAbortReason = "campaign_not_sendable";
        return result;
      }
    }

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

    let _itemsSinceStatusCheck = 0;
    for (const item of queueItems) {
      // Wave E — per-batch pause-mid-flight recheck. Cheap (single indexed
      // PK lookup) and bounds operator pause latency to ≤ DISPATCH_STATUS_RECHECK_EVERY
      // items rather than waiting for end-of-batch. Items not yet processed
      // are left in their current 'pending'/'queued' state for the next cycle
      // (which will be filtered out by the entry gate above OR by the storage
      // claim-time predicate added in Wave D).
      if (campaign.id != null && _itemsSinceStatusCheck >= DISPATCH_STATUS_RECHECK_EVERY) {
        _itemsSinceStatusCheck = 0;
        const recheck = await storage.getCampaign(campaign.id);
        const recheckStatus = recheck?.status || "unknown";
        if (!isCampaignSendable(recheckStatus)) {
          slog.info("dispatch_aborted_mid_batch_campaign_not_sendable", {
            campaignId: campaign.id,
            freshStatus: recheckStatus,
            processedSoFar: result.processed,
            successfulSoFar: result.successful,
            remainingItems: queueItems.length - result.processed,
          });
          result.engagementPaused = true;
          result.engagementReason = `Campaign paused mid-batch (status='${recheckStatus}'); dispatch aborted after ${result.processed} items`;
          result.dispatchAbortReason = "campaign_not_sendable";
          return result;
        }
      }
      _itemsSinceStatusCheck++;

      if (item.status === "deferred" || item.status === "queued") {
        await storage.updateQueueItem(item.id, { status: "pending", scheduledSendTime: null, error: null });
      }
      const contact = item.contactId ? await storage.getContact(item.contactId) : null;
      if (!contact) {
        await storage.updateQueueItem(item.id, { status: "failed", error: "Contact not found" });
        result.failed++;
        continue;
      }

      if (!isContactEligibleForCampaign(contact, campaign)) {
        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: `Contact not eligible (status=${contact.status}, marketingStatus=${contact.marketingStatus})`,
        });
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

      // NOTE: Per-node ISP throttle checks happen inside the node selection loop below (line ~991).
      // The old pre-check here incorrectly used nodeIds[0] instead of the actually selected node.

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
          const nodeIspCheck = ispThrottleManager.canSendToIsp(s.node.id, contact.email, !!s.node.warmupEnabled, s.node.warmupDay || 0, s.node.type);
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
            recordProviderSend(node.type);
            // B-DISPATCH-1 (2026-05-22): atomic settle via DispatchFinalizer.
            // Replaces the prior 3-write sequence (updateQueueItem,
            // createEvent('delivered'), separate dbPool.query for
            // campaigns.delivered_count) where a crash between the queue
            // flip and the campaign counter bump would permanently desync
            // campaigns.delivered_count. The finalizer collapses the
            // queue-flip + campaign-counter into a single atomic CTE,
            // idempotent via `WHERE delivered_at IS NULL`.
            // B-DISPATCH-1 (2026-05-22): gate ALL settlement-dependent side
            // effects on `settlement.rowsAffected > 0`. The architect review
            // caught that pre-fix, `incrementNodeSentCounters` + warmup
            // updates + hourly counter + Gmail warmup all ran even when the
            // finalizer was a no-op (concurrent webhook already settled the
            // row), violating at-most-once counter semantics and
            // double-bumping `nodes.sent_today` under race. Only
            // `resetBounceTracking` stays unconditional — it's keyed on the
            // recipient address, not the queue row, and is safe to call on
            // every successful provider.send regardless of which path won
            // the settle race.
            let settlement: { rowsAffected: number; campaignId: number | null } | null = null;
            try {
              settlement = await finalizeDelivered({
                queueItemId: item.id,
                deliveredAt: new Date(),
              });
              if (settlement.rowsAffected > 0) {
                await storage.createEvent({ eventType: "delivered", contactId: contact.id, campaignId: campaign.id, nodeId: node.id });
              }
            } catch (delivErr) {
              console.warn(`[multi-node] Failed to settle delivery for item ${item.id}: ${delivErr instanceof Error ? delivErr.message : String(delivErr)}`);
            }

            if (settlement && settlement.rowsAffected > 0) {
              await storage.incrementNodeSentCounters(node.id);
              if (node.warmupEnabled) {
                await storage.updateNode(node.id, { warmupTotalSent: (node.warmupTotalSent || 0) + 1 });
              }

              if (node.warmupEnabled) {
                const freshNode = await storage.getNode(node.id);
                const newSentToday = freshNode?.sentToday || 0;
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
            recordProviderFail(node.type);

            if (classification.shouldSuppress || classification.category === "hard_bounce") {
              recordProviderBounce(node.type);
            }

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

              if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_ESCALATION_THRESHOLD && !tracking.escalatedToGsl) {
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

    // T-B1: Unsubscribe URL host MUST align with the From: registered domain
    // (Gmail/Yahoo bulk-sender / RFC 8058). Use t.<sendingDomain>, which
    // nginx tracking vhost proxies to MailForge :5000 with TLS terminated
    // on the burner cert. Fall back to REPLIT_DEV_DOMAIN only in dev.
    const bareSendingDomain = (domain.domain || "").trim().toLowerCase();
    const trackingHost = bareSendingDomain
      ? (bareSendingDomain.startsWith("t.") ? bareSendingDomain : `t.${bareSendingDomain}`)
      : (process.env.REPLIT_DEV_DOMAIN || domain.domain);
    const brandSuffix = campaign.brandId ? `/${campaign.brandId}` : "";
    const { generateUnsubscribeToken } = await import("../utils/unsubscribe-token");
    const unsubToken = generateUnsubscribeToken(contact.id, campaign.brandId);
    const unsubscribeUrl = `https://${trackingHost}/api/unsubscribe/${contact.id}${brandSuffix}?t=${unsubToken}`;
    const unsubscribePageUrl = `https://${trackingHost}/unsubscribe/${contact.id}${brandSuffix}?t=${unsubToken}`;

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
    // Defensive subject hardening for the legacy non-Brain path.
    // Reuses the `brand` already fetched above (line ~1402) — no extra DB hit.
    try {
      const decision = generateSubject({
        current: subject,
        campaignName: campaign.name,
        brandName: brand?.name,
        metadata: null,
        recipientEmail: contact.email,
      });
      if (decision.replaced) {
        slog.info("subject_replaced_legacy", {
          campaignId: campaign.id,
          contactId: contact.id,
          reason: decision.reason,
          original: subject.slice(0, 80),
          replacement: decision.subject.slice(0, 80),
        });
        subject = decision.subject;
      }
    } catch (e) {
      slog.warn("subject_hardening_failed_legacy", { error: e instanceof Error ? e.message : String(e) });
    }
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
    
    // Deep-merge template translations on top (template overrides brand per-key, per-language)
    if (template?.translations) {
      try {
        const templateTranslations = typeof template.translations === 'string'
          ? JSON.parse(template.translations)
          : template.translations as Record<string, Record<string, string>>;
        for (const [lang, keys] of Object.entries(templateTranslations)) {
          if (!effectiveTranslations[lang]) {
            effectiveTranslations[lang] = keys as Record<string, string>;
          } else {
            effectiveTranslations[lang] = { ...effectiveTranslations[lang], ...(keys as Record<string, string>) };
          }
        }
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
    const stripOrphanTags = (input: string, label: string) => {
      return input.replace(/\{\{\s*[^}]+?\s*\}\}/g, (match) => {
        console.warn(`[Template] Unresolved placeholder stripped from ${label}: ${match} (campaign=${campaign.id}, contact=${contact.id})`);
        return '';
      });
    };
    subject = stripOrphanTags(subject, 'subject');
    html = stripOrphanTags(html, 'html');
    text = stripOrphanTags(text, 'text');

    // 4. Inject open tracking pixel and click tracking into all links.
    //    Use the brand's per-brand tracking host (e.g. track.canada777.com)
    //    so pixel + click URLs align with the From: domain — fixes the
    //    Gmail-spam misalignment signal. Falls back to APP_BASE_URL when
    //    the brand has no trackingDomain configured.
    if (html) {
      html = injectTracking(html, {
        contactId: contact.id,
        campaignId: campaign.id,
      }, { brand, sendingDomain: domain.domain });
    }

    // T-H3: Plain-text part also receives unsubscribe alignment.
    // Click-tracking can't be cleanly injected into plain-text (no anchor
    // tags to wrap), but the unsubscribe URL embedded in the text body
    // MUST match the From: domain or it triggers Gmail/Yahoo spam scoring.
    if (text && unsubscribeUrl) {
      const alignedUnsub = rewriteUnsubscribeHost(unsubscribeUrl, domain.domain);
      // Replace any cross-domain unsubscribe URL appearing in the plain-text
      // body. Conservative regex to avoid mangling unrelated URLs.
      text = text.replace(
        /https?:\/\/[a-zA-Z0-9.-]+\/(?:api\/)?unsubscribe[^\s)>"']*/gi,
        alignedUnsub
      );
    }

    await storage.updateQueueItem(item.id, { status: "sending", nodeId: node.id });

    if (!ispThrottleManager.acquireConnection(node.id, contact.email, node.type)) {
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
            "Feedback-ID": `${campaign.id}:${brand?.name || 'default'}:${domain.domain}:mailforge`,
            "Precedence": "bulk",
            "X-Auto-Response-Suppress": "OOF, AutoReply",
            "X-Campaign-ID": campaign.id.toString(),
            "X-Contact-ID": contact.id.toString(),
          },
          tags: [campaign.name, `campaign-${campaign.id}`],
        },
        { node, domain }
      );

      if (sendResult.success) {
        const now = new Date();
        // Bug A fix (2026-05-22): stamp sendingDomainId back onto the
        // send_queue row at dispatch time. Pre-fix, this column was NULL on
        // 100% of rows (9144/9144 over 24h) because no createQueueItem caller
        // passes it — the domain is only chosen here at dispatch. Per-domain
        // bounce attribution, warmup auto-promotion math, and domain-level
        // ROI all depended on this column. Locked by
        // script/test-sending-domain-id-stamped.ts.
        await storage.updateQueueItem(item.id, {
          status: "sent",
          sentAt: now,
          providerMessageId: sendResult.messageId,
          sendingDomainId: domain.id,
        });

        await storage.createEvent({
          eventType: "sent",
          contactId: contact.id,
          campaignId: campaign.id,
          nodeId: node.id,
        });

        // B-PROMO 2026-05-22: per-recipient sent feed.
        recordPromotionSendAsync({
          sendQueueId: item.id,
          campaignId: campaign.id,
          templateId: (campaign as any).templateId ?? null,
          brandId: (contact as any).brandId ?? (campaign as any).brandId ?? null,
          nodeId: node.id,
          contactId: contact.id,
          recipientEmail: contact.email,
          fromEmail: campaign.fromEmail || `noreply@${domain.domain}`,
          subject,
          htmlBody: html ?? null,
          textBody: text ?? null,
          provider: node.type,
          providerMessageId: sendResult.messageId ?? null,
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
      ispThrottleManager.releaseConnection(node.id, contact.email, node.type);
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

    const [totalQueue, pending, sent, failed, deferred] = await Promise.all([
      storage.getQueueCountByCampaign(campaign.id),
      storage.getQueueCountByCampaign(campaign.id, "queued"),
      storage.getQueueCountByCampaign(campaign.id, "sent"),
      storage.getQueueCountByCampaign(campaign.id, "failed"),
      storage.getQueueCountByCampaign(campaign.id, "deferred"),
    ]);

    return {
      totalQueue,
      pending: pending + deferred,
      sent,
      failed,
      nodeCapacity: nodeStatuses,
      allNodesAtCapacity,
    };
  }

  private lastDomainRepRefresh = 0;

  async deliverFromBrain(
    payload: BrainDeliveryPayload,
    nodeIds: number[],
    domainIds: number[],
    correlationId?: string
  ): Promise<{ success: boolean; error?: string; nodeId?: number; domainId?: number; messageId?: string }> {
    if (nodeIds.length === 0) {
      return { success: false, error: "No sending nodes available" };
    }

    if (domainIds.length > 1 && Date.now() - this.lastDomainRepRefresh > this.domainRepCacheMaxAge) {
      this.lastDomainRepRefresh = Date.now();
      // B-AUDIT-2026-05-22: was `.catch(() => {})` — a silent failure here
      // means stale reputation data, which can let burned/quarantined
      // domains stay in the candidate pool. Log so the infra alerter sees
      // it. Stays best-effort (non-blocking) but no longer silent.
      this.refreshDomainReputation(domainIds).catch((e) => {
        slog.warn("domain_reputation_refresh_failed", {
          domainIds,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }

    const recipientEngaged = payload.contactId ? await hasRecentEngagement(payload.contactId) : false;

    const nodeStatuses = await this.getNodeStatuses(nodeIds);

    // API engaged-comparison sampling. OFF by default (share=0) → effectiveStatuses
    // is the full pool, zero behavior change. When ops enables it:
    //   • COLD/unengaged (incl. Gmail) → SMTP only: API providers never see cold
    //     mail, so their reputation can't re-trip the breaker.
    //   • ENGAGED + in-sample (share probability) → API only: SES/Mailgun get a
    //     clean, like-for-like engaged segment to compare against SMTP.
    //   • ENGAGED + not-in-sample → SMTP only: keeps the API exposure to exactly
    //     the sampled share (no engaged overflow leaking onto the API nodes).
    // Decided ONCE per message (not per-candidate) so the routing is stable.
    let effectiveStatuses = nodeStatuses;
    if (API_ENGAGED_COMPARISON_SHARE > 0) {
      const apiAvailable = nodeStatuses.some(s => s.node.type !== "smtp" && s.isAvailable && s.remaining > 0);
      const sampledToApi = recipientEngaged && apiAvailable && Math.random() < API_ENGAGED_COMPARISON_SHARE;
      const filtered = sampledToApi
        ? nodeStatuses.filter(s => s.node.type !== "smtp")
        : nodeStatuses.filter(s => s.node.type === "smtp");
      // Never empty the pool — fall back to the full set rather than drop the send.
      if (filtered.length > 0) {
        effectiveStatuses = filtered;
        slog.info("api_engaged_comparison_route", {
          recipient: payload.recipientEmail,
          contactId: payload.contactId,
          engaged: recipientEngaged,
          sampledToApi,
          share: API_ENGAGED_COMPARISON_SHARE,
          target: sampledToApi ? "api" : "smtp",
        });
      }
    }

    const availableStatuses: NodeStatus[] = [];
    const ispThrottleWaits: Array<{ nodeId: number; waitMs: number; reason: string }> = [];
    for (const s of effectiveStatuses) {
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

      if (s.node.type === "smtp") {
        if (isSmtpHourlyLimitReached(s.node.id, s.node)) {
          slog.info("smtp_hourly_limit_skip", {
            nodeId: s.node.id,
            nodeName: s.node.name,
            hourlySends: getSmtpHourlySendCount(s.node.id),
            hourlyLimit: getSmtpHourlyLimit(s.node),
          });
          continue;
        }
        const recipientDomain = payload.recipientEmail.split("@")[1]?.toLowerCase() || "";
        const isGmailRecipient = recipientDomain === "gmail.com" || recipientDomain === "googlemail.com";
        const hasApiNodes = effectiveStatuses.some(ns => ns.node.type !== "smtp" && ns.isAvailable && ns.remaining > 0);
        if (isGmailRecipient && hasApiNodes) {
          slog.info("smtp_gmail_block", {
            nodeId: s.node.id,
            nodeName: s.node.name,
            recipient: payload.recipientEmail,
            reason: "SMTP nodes deliver to Gmail spam — routing to API provider instead",
          });
          continue;
        }
        // T-OVH-20: per-SMTP-candidate engagement gate. Outcomes counted
        // in engagement-stats so /api/v1/ovh/engagement-gate/stats can
        // surface the 7-day trend that's the spec's success metric.
        const { recordEngagementOutcome } = await import("../utils/engagement-stats");
        if (!payload.contactId) {
          recordEngagementOutcome("allowed_no_contact_id");
        } else if (recipientEngaged) {
          recordEngagementOutcome("allowed_engaged");
        } else if (hasApiNodes) {
          recordEngagementOutcome("skipped_unengaged");
          slog.info("smtp_engagement_gate_skip", {
            nodeId: s.node.id,
            nodeName: s.node.name,
            contactId: payload.contactId,
            recipient: payload.recipientEmail,
            reason: `No open in last ${ENGAGEMENT_OPEN_DAYS}d and no click in last ${ENGAGEMENT_CLICK_DAYS}d — routing to API provider`,
          });
          continue;
        } else {
          recordEngagementOutcome("fallback_no_api");
          slog.info("smtp_engagement_gate_fallback", {
            nodeId: s.node.id,
            nodeName: s.node.name,
            contactId: payload.contactId,
            recipient: payload.recipientEmail,
            reason: "No API providers available — allowing SMTP for unengaged contact",
          });
        }
      }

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
      const nodeIspCheck = ispThrottleManager.canSendToIsp(s.node.id, payload.recipientEmail, !!s.node.warmupEnabled, s.node.warmupDay || 0, s.node.type);
      if (!nodeIspCheck.allowed) {
        ispThrottleWaits.push({ nodeId: s.node.id, waitMs: nodeIspCheck.waitMs || 0, reason: nodeIspCheck.reason || "" });
        continue;
      }
      availableStatuses.push(s);
    }

    if (availableStatuses.length === 0 && ispThrottleWaits.length > 0) {
      const burstWaits = ispThrottleWaits.filter(w => w.waitMs > 0 && w.waitMs <= 5000);
      if (burstWaits.length > 0) {
        const minWait = Math.min(...burstWaits.map(w => w.waitMs));
        slog.info("burst_cooldown_wait", {
          recipient: payload.recipientEmail,
          waitMs: minWait,
          nodesWaiting: burstWaits.length,
        });
        await new Promise(resolve => setTimeout(resolve, minWait + 50));

        for (const s of effectiveStatuses) {
          if (!s.isAvailable || s.remaining <= 0) continue;
          if (isWarmupLocked(s.node.id)) continue;
          if (isNodeBlockedForIsp(s.node.id, payload.recipientEmail)) continue;
          const retryCheck = ispThrottleManager.canSendToIsp(s.node.id, payload.recipientEmail, !!s.node.warmupEnabled, s.node.warmupDay || 0, s.node.type);
          if (retryCheck.allowed) {
            availableStatuses.push(s);
          }
        }
      }
    }

    // G9: TZ-aware OVH preference. Soft bias — only narrows when we have a real
    // choice (smtp + API both present) and recipient's local hour is in the prime
    // window. Engagement gate above already ensured smtp candidates here are for
    // engaged recipients (or no API providers exist at all). Never empties the pool.
    if (
      TZ_OVH_PREF_ENABLED &&
      payload.contactId &&
      availableStatuses.length > 1
    ) {
      const smtpCandidates = availableStatuses.filter(s => s.node.type === "smtp");
      const apiCandidates = availableStatuses.filter(s => s.node.type !== "smtp");
      if (smtpCandidates.length > 0 && apiCandidates.length > 0) {
        const tz = await getContactTimezone(payload.contactId);
        if (tz) {
          const localHour = getLocalHourInTz(tz);
          if (
            localHour !== null &&
            localHour >= TZ_PRIME_HOUR_START &&
            localHour < TZ_PRIME_HOUR_END
          ) {
            slog.info("tz_ovh_preference", {
              contactId: payload.contactId,
              recipient: payload.recipientEmail,
              timezone: tz,
              localHour,
              primeWindow: `${TZ_PRIME_HOUR_START}-${TZ_PRIME_HOUR_END}`,
              smtpCandidates: smtpCandidates.length,
              apiCandidates: apiCandidates.length,
              dryRun: TZ_OVH_PREF_DRY_RUN,
              action: TZ_OVH_PREF_DRY_RUN ? "log_only" : "filter_to_smtp",
            });
            if (!TZ_OVH_PREF_DRY_RUN) {
              availableStatuses.length = 0;
              availableStatuses.push(...smtpCandidates);
            }
          }
        }
      }
    }

    if (availableStatuses.length === 0) {
      const skipReasons = nodeStatuses.map(s => ({
        nodeId: s.node.id,
        name: s.node.name,
        available: s.isAvailable,
        remaining: s.remaining,
        warmupLocked: isWarmupLocked(s.node.id),
        ispBlocked: isNodeBlockedForIsp(s.node.id, payload.recipientEmail),
      }));
      slog.warn("all_nodes_exhausted", {
        recipient: payload.recipientEmail,
        isp: getRecipientIspGroup(payload.recipientEmail),
        nodeCount: nodeStatuses.length,
        skipReasons,
        ispThrottleWaits,
      });
      return { success: false, error: "All nodes at capacity or ISP-throttled" };
    }

    const warmupSmtpNodes = availableStatuses.filter(s =>
      s.node.warmupEnabled && s.node.type === "smtp" && s.remaining > 0 && (s.node.warmupDay || 1) <= 14
    );
    const totalWarmupRemaining = warmupSmtpNodes.reduce((sum, s) => sum + s.remaining, 0);
    const totalAllRemaining = availableStatuses.reduce((sum, s) => sum + s.remaining, 0);
    const warmupShareRatio = totalAllRemaining > 0 ? totalWarmupRemaining / totalAllRemaining : 0;
    const avgWarmupDay = warmupSmtpNodes.length > 0
      ? warmupSmtpNodes.reduce((sum, s) => sum + (s.node.warmupDay || 1), 0) / warmupSmtpNodes.length
      : 0;
    const dynamicFloor = avgWarmupDay <= 3 ? 0.10 : avgWarmupDay <= 7 ? 0.15 : 0.20;

    let selectedStatus: NodeStatus;

    if (payload.preferredNodeType) {
      selectedStatus = availableStatuses.find(s => s.node.type === payload.preferredNodeType) || availableStatuses[0];
    } else if (warmupSmtpNodes.length > 0 && Math.random() < Math.max(warmupShareRatio, dynamicFloor)) {
      const isGmail = isGmailRecipient(payload.recipientEmail);

      if (isGmail) {
        const apiPool = availableStatuses.filter(s => s.node.type !== "smtp");
        const candidates = apiPool.length > 0 ? apiPool : availableStatuses;
        let picked = candidates[0];
        if (candidates.length > 1) {
          const totalRem = candidates.reduce((sum, s) => sum + Math.max(0, s.remaining), 0);
          if (totalRem > 0) {
            let roll = Math.random() * totalRem;
            for (const cs of candidates) {
              roll -= Math.max(0, cs.remaining);
              if (roll <= 0) { picked = cs; break; }
            }
          }
        }
        selectedStatus = picked;
        slog.info("gmail_provider_preference", {
          recipient: payload.recipientEmail,
          selectedNodeId: selectedStatus.node.id,
          selectedProvider: selectedStatus.node.type,
          selectedRemaining: selectedStatus.remaining,
          candidatesConsidered: candidates.length,
          reason: "Gmail capacity-weighted across API providers (SES + Mailgun + SendGrid)",
        });
      } else {
        const totalRemaining = warmupSmtpNodes.reduce((s, n) => s + n.remaining, 0);
        if (totalRemaining > 0) {
          let roll = Math.random() * totalRemaining;
          let picked = warmupSmtpNodes[0];
          for (const ws of warmupSmtpNodes) {
            roll -= ws.remaining;
            if (roll <= 0) { picked = ws; break; }
          }
          selectedStatus = picked;
        } else {
          selectedStatus = warmupSmtpNodes[this.nodeIndex % warmupSmtpNodes.length];
          this.nodeIndex++;
        }
        slog.info("warmup_proportional_routing", {
          nodeId: selectedStatus.node.id,
          nodeName: selectedStatus.node.name,
          remaining: selectedStatus.remaining,
          warmupDay: selectedStatus.node.warmupDay,
          totalWarmupRemaining,
          warmupSharePct: (warmupShareRatio * 100).toFixed(1),
        });
      }
    } else {
      const isGmail = isGmailRecipient(payload.recipientEmail);
      const nonWarmupStatuses = warmupSmtpNodes.length > 0
        ? availableStatuses.filter(s => !(s.node.warmupEnabled && s.node.type === "smtp" && (s.node.warmupDay || 1) <= 14))
        : availableStatuses;
      const roiPool = nonWarmupStatuses.length > 0 ? nonWarmupStatuses : availableStatuses;

      if (isGmail) {
        const apiPool = roiPool.filter(s => s.node.type !== "smtp");
        const candidates = apiPool.length > 0 ? apiPool : roiPool;
        let picked = candidates[0];
        if (candidates.length > 1) {
          const totalRem = candidates.reduce((sum, s) => sum + Math.max(0, s.remaining), 0);
          if (totalRem > 0) {
            let roll = Math.random() * totalRem;
            for (const cs of candidates) {
              roll -= Math.max(0, cs.remaining);
              if (roll <= 0) { picked = cs; break; }
            }
          }
        }
        selectedStatus = picked;
        slog.info("gmail_provider_preference", {
          recipient: payload.recipientEmail,
          selectedNodeId: selectedStatus.node.id,
          selectedProvider: selectedStatus.node.type,
          selectedRemaining: selectedStatus.remaining,
          candidatesConsidered: candidates.length,
          reason: "Gmail capacity-weighted across API providers (SES + Mailgun + SendGrid)",
        });
      } else {
        const roiWeights = getOptimalProviderWeights();
        const weightedResult = this.selectWeightedNode(roiPool, [], roiWeights);
        selectedStatus = weightedResult || roiPool[0];
      }
    }

    const node = selectedStatus.node;

    let domain: SendingDomain | null = null;
    if (domainIds.length > 0) {
      const allCandidates: SendingDomain[] = [];
      for (const dId of domainIds) {
        const d = await storage.getDomain(dId);
        if (
          d &&
          d.warmupStatus !== "burned" &&
          d.warmupStatus !== "quarantined" &&
          d.dkimStatus !== "disabled" &&
          (d.hardDailyLimit ?? 0) > 0
        ) {
          allCandidates.push(d);
        } else if (d) {
          slog.warn("brain_domain_excluded", {
            domain: d.domain,
            domainId: d.id,
            warmupStatus: d.warmupStatus,
            dkimStatus: d.dkimStatus,
            hardDailyLimit: d.hardDailyLimit ?? 0,
            reason:
              d.warmupStatus === "quarantined" ? "quarantined"
              : d.warmupStatus === "burned" ? "burned"
              : d.dkimStatus === "disabled" ? "dkim_disabled"
              : (d.hardDailyLimit ?? 0) <= 0 ? "hard_limit_zero"
              : "unknown",
          });
        }
      }

      const nodeCompatibleCandidates = await Promise.all(allCandidates.map(async d => {
        if (!d.nodeId) return d;
        const anchorNode = await storage.getNode(d.nodeId);
        if (!anchorNode) return null;
        if (anchorNode.type === node.type) return d;
        if (d.nodeId === node.id) return d;
        return null;
      })).then(results => results.filter((d): d is NonNullable<typeof d> => d !== null));

      const candidateDomains = nodeCompatibleCandidates.filter(d => {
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
        if (node.type === "ses" && !isDomainSesCompatible(d.domain)) {
          slog.info("ses_domain_skip", {
            domain: d.domain,
            domainId: d.id,
            reason: "Domain not verified as SES identity",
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
        const recipientIsp = ispThrottleManager.getIspForEmail(payload.recipientEmail) || "other";
        const bestDomain = this.selectBestDomain(candidateDomains, recipientIsp);
        domain = bestDomain || candidateDomains[this.brainDomainIndex % candidateDomains.length];
        this.brainDomainIndex++;
        slog.info("brain_domain_rotation", {
          selectedDomain: domain.domain,
          domainId: domain.id,
          domainIndex: (this.brainDomainIndex - 1) % candidateDomains.length,
          totalDomains: candidateDomains.length,
          sentToday: domain.sentToday || 0,
          hardDailyLimit: domain.hardDailyLimit || 0,
          recipientIsp,
          selectionMethod: bestDomain ? "reputation_weighted" : "round_robin",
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

    if (!ispThrottleManager.acquireConnection(node.id, payload.recipientEmail, node.type)) {
      return { success: false, error: "ISP concurrent connection limit reached" };
    }

    try {
      // Resolve per-brand tracking host (Sprint 2 — Tracking Realignment).
      // Brain payloads include brandId; look up the brand's trackingDomain
      // so pixel + click URLs match the sending domain.
      let brainBrand: { trackingDomain?: string | null } | null = null;
      if (payload.brandId) {
        try {
          brainBrand = await storage.getBrand(payload.brandId) ?? null;
        } catch (e) {
          slog.warn("brain_brand_lookup_failed", { brandId: payload.brandId, error: e instanceof Error ? e.message : String(e) });
        }
      }

      let html = payload.renderedHtml;
      if (html) {
        html = injectTracking(html, {
          contactId: payload.contactId,
          campaignId: payload.campaignId,
        }, { brand: brainBrand, sendingDomain: domain.domain });
      }
      // T-H2: hash is computed AFTER all final HTML transformations
      // (tracking + token auto-repair) — see end of token-leak guard block.

      // Defensive subject hardening — Brain occasionally ships placeholder
      // subjects equal to the campaign name (e.g. "Escalation - Brasil777")
      // which kills inbox placement. Replace with a metadata-driven subject
      // when the incoming one is empty / placeholder / matches campaign name.
      //
      // Hot-path optimisation: reuse `brainBrand` already fetched above for
      // the tracking host, and look up the campaign via a small TTL cache
      // (campaigns are mostly small and re-used across many recipients).
      try {
        const campaignForSubject = await getCachedCampaignName(payload.campaignId);
        const decision = generateSubject({
          current: payload.renderedSubject,
          campaignName: campaignForSubject,
          brandName: (brainBrand as any)?.name,
          metadata: payload.metadata as Record<string, any> | undefined,
          recipientEmail: payload.recipientEmail,
        });
        if (decision.replaced) {
          slog.info("subject_replaced", {
            campaignId: payload.campaignId,
            contactId: payload.contactId,
            reason: decision.reason,
            original: (payload.renderedSubject || "").slice(0, 80),
            replacement: decision.subject.slice(0, 80),
          });
          payload.renderedSubject = decision.subject;
        }
      } catch (e) {
        slog.warn("subject_hardening_failed", { error: e instanceof Error ? e.message : String(e) });
      }

      // ─────────────────────────────────────────────────────────────────────
      // F-0 GUARD: Unrendered template-token leak protection.
      //
      // Brain occasionally ships payloads where its renderer left literal
      // {{name}} / {{firstName}} / {{first_name}} tokens in the subject and
      // body (because the contact had no name field, or the renderer used a
      // different token name than the template). 5%+ of recent queue rows
      // were affected. We must NEVER hand "{{name}}, 50 Free Spins…" to an
      // ESP — it destroys sender reputation and is visibly broken in inboxes.
      //
      // Strategy: auto-repair the well-known name tokens with no fallback
      // word (drop the personalization), then scan for any remaining unknown
      // token. If found → fail-fast with structured error. Worker will not
      // retry-loop because the row's brain_payload is the source of truth and
      // re-claiming it would re-fail identically.
      try {
        const NAME_TOKEN_RE = /\{\{\s*(name|firstName|first_name|fullName|full_name)\s*\}\}/gi;
        const ANY_TOKEN_RE  = /\{\{\s*[a-zA-Z_][a-zA-Z0-9_.]*\s*\}\}/g;

        const stripLeadingNameClause = (s: string): string =>
          s.replace(/^\s*\{\{\s*(name|firstName|first_name|fullName|full_name)\s*\}\}\s*,\s*/i, "")
           .replace(NAME_TOKEN_RE, "there");

        let repairedSubject = false;
        let repairedHtml = false;

        if (payload.renderedSubject && NAME_TOKEN_RE.test(payload.renderedSubject)) {
          NAME_TOKEN_RE.lastIndex = 0;
          const before = payload.renderedSubject;
          payload.renderedSubject = stripLeadingNameClause(payload.renderedSubject);
          repairedSubject = before !== payload.renderedSubject;
        }
        if (html && NAME_TOKEN_RE.test(html)) {
          NAME_TOKEN_RE.lastIndex = 0;
          const before = html;
          html = html.replace(NAME_TOKEN_RE, "there");
          repairedHtml = before !== html;
        }

        if (repairedSubject || repairedHtml) {
          slog.info("template_token_auto_repaired", {
            campaignId: payload.campaignId,
            contactId: payload.contactId,
            subjectRepaired: repairedSubject,
            htmlRepaired: repairedHtml,
            subjectAfter: (payload.renderedSubject || "").slice(0, 80),
          });
        }

        // After auto-repair, scan for any remaining unknown tokens. If found,
        // refuse to send — better a logged failure than a broken inbox.
        const remainingInSubject = payload.renderedSubject?.match(ANY_TOKEN_RE) || [];
        const remainingInHtml    = html?.match(ANY_TOKEN_RE) || [];
        if (remainingInSubject.length > 0 || remainingInHtml.length > 0) {
          ispThrottleManager.releaseConnection(node.id, payload.recipientEmail, node.type);
          const tokens = Array.from(new Set([...remainingInSubject, ...remainingInHtml])).slice(0, 5).join(",");
          slog.error("UNRENDERED_TEMPLATE_TOKEN", {
            campaignId: payload.campaignId,
            contactId: payload.contactId,
            recipient: payload.recipientEmail,
            tokens,
            subjectSample: (payload.renderedSubject || "").slice(0, 120),
          });
          return {
            success: false,
            error: `UNRENDERED_TEMPLATE_TOKEN: ${tokens}`,
          };
        }
      } catch (e) {
        slog.warn("token_leak_guard_failed", { error: e instanceof Error ? e.message : String(e) });
      }

      // Unsub-fix 2026-07-23: Brain's unsubscribeUrl points at
      // admin.play-777-now.com/api/unsubscribe?userId=…&token=… which (a) sits
      // behind Brain's admin auth wall (401 for recipients) and (b) after the
      // T-B1 host rewrite lands on MailForge as /api/unsubscribe?userId=… — a
      // path MailForge has NO route for (its routes are
      // /api/unsubscribe/:contactId). Result: Gmail one-click POSTs 404'd and
      // body links rendered the SPA — zero successful unsubscribes since
      // early April, driving spam-marks and reputation collapse. Fix: mint
      // MailForge's own HMAC-tokenized unsubscribe URLs on t.<sendingDomain>
      // (nginx tracking vhost → :5000, TLS verified live on all five active
      // t.* hosts 2026-07-23) and use them in BOTH the List-Unsubscribe
      // header (RFC 8058 one-click POST) and the email body.
      let brainUnsubHeaderUrl: string | null = null;
      let brainUnsubPageUrl: string | null = null;
      if (payload.contactId && payload.contactId > 0) {
        try {
          const bareDom = (domain.domain || "").trim().toLowerCase();
          const unsubHost = bareDom
            ? (bareDom.startsWith("t.") ? bareDom : `t.${bareDom}`)
            : null;
          if (unsubHost) {
            const mfBrandId = payload.brandId ?? null;
            const unsubToken = generateUnsubscribeToken(payload.contactId, mfBrandId);
            const brandSuffix = mfBrandId ? `/${mfBrandId}` : "";
            brainUnsubHeaderUrl = `https://${unsubHost}/api/unsubscribe/${payload.contactId}${brandSuffix}?t=${unsubToken}`;
            brainUnsubPageUrl = `https://${unsubHost}/unsubscribe/${payload.contactId}${brandSuffix}?t=${unsubToken}`;
            const unsubPageUrl = brainUnsubPageUrl;
            // Replace Brain-shape unsubscribe links in the body (query-string
            // form `/api/unsubscribe?…` — matches both the original
            // admin.play-777-now.com URL and its T-B1 host-rewritten form;
            // does NOT match MailForge's own `/api/unsubscribe/<id>` shape).
            const BRAIN_UNSUB_RE = /https?:\/\/[^\s"'<>]*\/api\/unsubscribe\?[^\s"'<>]*/gi;
            if (html) html = html.replace(BRAIN_UNSUB_RE, unsubPageUrl);
          }
        } catch (e) {
          slog.warn("brain_unsub_rewrite_failed", {
            contactId: payload.contactId,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      // T-H2: Persist a SHA-256 of the truly-final HTML for ~1% of sends.
      // Done after BOTH injectTracking() and the F-0 token-repair guard so
      // the hash matches the bytes actually handed to the ESP. Stored in
      // events.meta.final_html_sha256 by the brain-queue-worker downstream.
      if (html && Math.random() < (Number(process.env.FINAL_HTML_SAMPLE_RATE) || 0.01)) {
        try {
          (payload as any).__finalHtmlSha256 = computeFinalHtmlSha256(html);
        } catch (e) {
          slog.warn("final_html_sha256_compute_failed", {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      const sendStartMs = Date.now();
      const rotatedFrom = domain
        ? payload.fromEmail.replace(/@[^@]+$/, `@${domain.domain}`)
        : payload.fromEmail;

      let textBody = payload.renderedText || undefined;
      // Unsub-fix 2026-07-23: Brain's renderedText may embed the dead
      // admin.play-777-now.com unsubscribe URL — align it with the working
      // MailForge page URL too (html-derived text below already inherits the
      // replacement done on `html`).
      if (textBody && brainUnsubPageUrl) {
        textBody = textBody.replace(/https?:\/\/[^\s"'<>)]*\/api\/unsubscribe\?[^\s"'<>)]*/gi, brainUnsubPageUrl);
      }
      if (!textBody && html) {
        textBody = html
          .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<\/p>/gi, "\n\n")
          .replace(/<\/div>/gi, "\n")
          .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
          .replace(/<[^>]+>/g, "")
          .replace(/&nbsp;/gi, " ")
          .replace(/&amp;/gi, "&")
          .replace(/&lt;/gi, "<")
          .replace(/&gt;/gi, ">")
          .replace(/\s+/g, " ")
          .replace(/\n{3,}/g, "\n\n")
          .trim()
          .substring(0, 5000);
      }

      const sendResult = await provider.send(
        {
          to: payload.recipientEmail,
          from: rotatedFrom,
          fromName: payload.fromName || undefined,
          replyTo: payload.replyTo || undefined,
          subject: payload.renderedSubject,
          html: html || undefined,
          text: textBody,
          headers: {
            // T-B1: Brain may send a misaligned unsubscribeUrl (e.g.
            // admin.play-777-now.com). Rewrite host to t.<sendingDomain>
            // so List-Unsubscribe aligns with From: domain (RFC 8058).
            // Unsub-fix 2026-07-23: prefer MailForge's own tokenized URL
            // (see rewrite block above) — the Brain URL is a dead end for
            // recipients. Host-rewrite fallback only when we could not mint
            // a MailForge URL (no contactId).
            "List-Unsubscribe": `<${brainUnsubHeaderUrl ?? rewriteUnsubscribeHost(payload.unsubscribeUrl, domain.domain)}>${payload.unsubscribeMailto ? `, <${payload.unsubscribeMailto}>` : ''}`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "Feedback-ID": `${payload.campaignId}:${payload.brandId || 'default'}:${domain.domain}:mailforge`,
            "Precedence": "bulk",
            "X-Auto-Response-Suppress": "OOF, AutoReply",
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
        // B-PROMO 2026-05-22: per-recipient sent feed (brain-push path).
        recordPromotionSendAsync({
          sendQueueId: (payload as any).queueItemId ?? null,
          campaignId: payload.campaignId ?? null,
          templateId: (payload as any).templateId ?? null,
          brandId: payload.brandId ?? null,
          nodeId: node.id,
          contactId: (payload as any).contactId ?? null,
          recipientEmail: payload.recipientEmail,
          fromEmail: rotatedFrom,
          subject: payload.renderedSubject,
          htmlBody: html ?? null,
          textBody: textBody ?? null,
          provider: node.type,
          providerMessageId: sendResult.messageId ?? null,
        });

        ispThrottleManager.recordSend(node.id, payload.recipientEmail);
        await storage.incrementNodeSentCounters(node.id);
        if (node.type === "smtp") {
          incrementSmtpHourlySend(node.id);
        }
        if (node.warmupEnabled) {
          await storage.updateNode(node.id, { warmupTotalSent: (node.warmupTotalSent || 0) + 1 });
        }

        try {
          await storage.incrementDomainSentCounter(domain.id);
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

        if (node.type === "ses" && sendResult.error && /not verified|identity.*failed/i.test(sendResult.error)) {
          const rejectedDomain = domain?.domain;
          if (rejectedDomain) {
            markDomainSesRejected(rejectedDomain);
            slog.warn("ses_identity_auto_blocked", {
              domain: rejectedDomain,
              error: sendResult.error,
              nodeId: node.id,
            });
          }
        }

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
      ispThrottleManager.releaseConnection(node.id, payload.recipientEmail, node.type);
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
