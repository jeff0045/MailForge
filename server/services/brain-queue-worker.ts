import { storage } from "../storage";
import { MultiNodeProcessor } from "./multi-node-processor";
import { ispThrottleManager } from "./isp-throttle-manager";
import { telemetryCollector } from "./telemetry-collector";
import { traceCorridor } from "./trace-corridor";
import { bounceClassifier } from "./bounce-classifier";
import { createLogger } from "../utils/structured-logger";
import { resolveBrainCallbackUrl, notifyBrainCallback } from "../utils/brain-callback";
import { recordHeartbeat, registerExpectedWorker } from "../utils/heartbeat";
import { SOFT_BOUNCE_ESCALATION_THRESHOLD } from "../utils/bounce-thresholds";
import { depositorSunsetExempt, GENUINE_ENGAGEMENT_EVENT_SQL } from "../utils/depositor-sunset";
import type { SendQueue } from "@shared/schema";
import { exec } from "child_process";

const log = createLogger("brain-worker");

const POLL_INTERVAL_MS = 1500;
const BATCH_SIZE = 200;
const MAX_CONCURRENT = 20;

// T-IMMEDIATE-KICK (2026-05-25): when a high-priority bonus email arrives
// (e.g. post-AI-call bonus dispatch from Brain), the 1500ms poll tick is
// the dominant latency component (avg ~750ms wait). `kickBrainQueueWorker`
// lets the /api/v1/deliver route trigger an immediate claim cycle outside
// the polling loop. Guarded by isProcessing/stopRequested so it cannot
// double-run with the interval tick or race shutdown. Fail-safe: if the
// kick throws, the next 1500ms interval will retry normally.
export async function kickBrainQueueWorker(reason: string = "external"): Promise<void> {
  if (isProcessing || stopRequested) return;
  isProcessing = true;
  try {
    await processBrainQueue();
    recordHeartbeat("brain_worker");
    log.info("worker_kicked", { reason });
  } catch (error) {
    log.error("kick_error", { reason, error: error instanceof Error ? error.message : String(error) });
  } finally {
    isProcessing = false;
  }
}

let cachedRoutingRules: any[] | null = null;
let routingRulesCacheTime = 0;
const ROUTING_RULES_CACHE_TTL = 60_000;

async function getCachedRoutingRules() {
  const now = Date.now();
  if (cachedRoutingRules && now - routingRulesCacheTime < ROUTING_RULES_CACHE_TTL) {
    return cachedRoutingRules;
  }
  cachedRoutingRules = await storage.getRoutingRules();
  routingRulesCacheTime = now;
  return cachedRoutingRules;
}
const STAGGER_DELAY_MS = 150;

const THROTTLE_PATTERNS = [
  /all nodes at capacity/i,
  /no sending nodes available/i,
  /isp.*(throttl|cooldown|backoff|limit)/i,
  /burst cooldown/i,
  /concurrent connection limit/i,
  /hourly limit reached/i,
  /daily limit reached/i,
  /warmup limit reached/i,
  /warmup locked/i,
  /no sending domain available/i,
];

const SMTP_REPUTATION_ERRORS = [
  /554.*access denied/i,
  /554.*recipient.*rejected/i,
  /554.*5\.7\.1/i,
  /421.*4\.7\./i,
  /spamhaus/i,
  /sorbs/i,
  /barracuda.*blocked/i,
];

const GREYLIST_PATTERNS = [
  /421 4\.7\.\d+.*grey/i,
  /450 4\.7\.\d+.*grey/i,
  /greylisted/i,
  /greylist/i,
  /grey.*list/i,
  /421.*try again later/i,
  /450.*try again later/i,
];

const GREYLIST_IP_PAUSE_MS = 4 * 60 * 60 * 1000;

function isThrottleError(error: string): boolean {
  return THROTTLE_PATTERNS.some(p => p.test(error));
}

// ── P1: Capacity-exhaustion deferral ─────────────────────────────────────
// Pre-P1, a row hitting "No sending domain available" / "All nodes at capacity"
// was requeued with status='queued' but WITHOUT bumping scheduled_send_time.
// The next claim tick (~1.5s) picked it up immediately, hit the same capacity
// wall, burned its 10-retry budget in ~30s, and died as status='failed'.
// This was the root cause of 22k+/day "Throttled 10 times" failures.
//
// P1 fix: on a capacity-class throttle, push scheduled_send_time forward with
// exponential backoff. The row stays status='queued' (visible to ops; picked
// up when the time arrives). `attempts` is NOT incremented — capacity defers
// consume from a separate `brain_payload.deferState.capacityDeferCount` budget,
// keeping the 5-attempt transport budget intact for actual transport tries.
//
// Hard cap by queue-age (default 6h since created_at): terminal `failed` with
// error="capacity_expired ...". T003/P2 will swap this for a dedicated
// `failed_capacity_expired` status so SLO denominators stop counting it as a
// real transport failure.
//
// Rollout: env CAPACITY_DEFER_MODE
//   off     — bypass entirely, legacy 10-retry-then-fail
//   log     — compute + log what the defer would be, then fall through to legacy
//   enforce — actually defer
// Ship as `log` first to verify the math against production traffic, then flip
// to `enforce` after a quiet log soak.
export type CapacityDeferMode = "off" | "log" | "enforce";
export function getCapacityDeferMode(): CapacityDeferMode {
  const v = (process.env.CAPACITY_DEFER_MODE || "log").toLowerCase();
  if (v === "off" || v === "log" || v === "enforce") return v;
  return "log";
}
// NOTE: CAPACITY_DEFER_MAX_AGE_SECONDS is read at module load — env flips require
// a process restart (PM2 `pm2 restart mailforge --update-env`). Mode is read per
// call (see getCapacityDeferMode) so the rollout flip log→enforce is instant.
const CAPACITY_DEFER_MAX_AGE_SECONDS = Number(process.env.CAPACITY_DEFER_MAX_AGE_SECONDS || 21600);
const CAPACITY_DEFER_BASE_BACKOFF_SECONDS = 60;
const CAPACITY_DEFER_MAX_BACKOFF_SECONDS = 1800;
const CAPACITY_DEFER_JITTER_RATIO = 0.2;

export function computeCapacityBackoffMs(deferCount: number, rand: () => number = Math.random): number {
  const safeCount = Math.max(0, Math.min(deferCount, 8));
  const base = CAPACITY_DEFER_BASE_BACKOFF_SECONDS * Math.pow(2, safeCount);
  // Apply jitter THEN cap, so the final delay never exceeds the documented
  // 30-minute ceiling (architect P1 review caveat #1).
  const jitter = Math.floor(rand() * (base * CAPACITY_DEFER_JITTER_RATIO));
  const total = Math.min(base + jitter, CAPACITY_DEFER_MAX_BACKOFF_SECONDS);
  return total * 1000;
}

interface CapacityDeferState {
  capacityDeferCount: number;
  lastDeferAt: string;
  lastDeferReason: string;
}

export type CapacityDeferOutcome = "deferred" | "expired" | "fallthrough";

export async function handleCapacityDeferral(
  item: SendQueue,
  errorMsg: string,
  itemLog: any,
  corrId: string | null | undefined,
): Promise<CapacityDeferOutcome> {
  const mode = getCapacityDeferMode();
  if (mode === "off") return "fallthrough";

  const payload: any = (item.brainPayload as any) || {};
  const existing: CapacityDeferState | undefined = payload.deferState;
  const currentDeferCount = existing?.capacityDeferCount ?? 0;
  const newDeferCount = currentDeferCount + 1;
  const createdMs = item.createdAt ? new Date(item.createdAt).getTime() : Date.now();
  const ageMs = Date.now() - createdMs;
  const ageHours = Math.round((ageMs / 3_600_000) * 10) / 10;
  const expired = ageMs > CAPACITY_DEFER_MAX_AGE_SECONDS * 1000;
  const backoffMs = computeCapacityBackoffMs(currentDeferCount);
  const nextRetryAt = new Date(Date.now() + backoffMs);

  if (mode === "log") {
    itemLog?.info?.("capacity_defer_log_only", {
      queueItemId: item.id,
      mode,
      deferCount: newDeferCount,
      backoffSec: Math.round(backoffMs / 1000),
      ageHours,
      wouldExpire: expired,
      reason: errorMsg,
    });
    return "fallthrough";
  }

  // mode === "enforce"
  if (expired) {
    await storage.updateQueueItem(item.id, {
      status: "failed",
      error: `capacity_expired after ${newDeferCount} defers over ${ageHours}h: ${errorMsg}`,
    } as any);
    itemLog?.warn?.("capacity_defer_expired", {
      queueItemId: item.id,
      deferCount: newDeferCount,
      ageHours,
      reason: errorMsg,
    });
    if (corrId) {
      traceCorridor.recordTransition(corrId, "failed", {
        queueItemId: item.id,
        error: errorMsg,
        metadata: { reason: "capacity_expired", deferCount: newDeferCount, ageHours },
      });
    }
    return "expired";
  }

  const newDeferState: CapacityDeferState = {
    capacityDeferCount: newDeferCount,
    lastDeferAt: new Date().toISOString(),
    lastDeferReason: errorMsg,
  };
  const newPayload = { ...payload, deferState: newDeferState };

  await storage.updateQueueItem(item.id, {
    status: "queued",
    scheduledSendTime: nextRetryAt,
    error: `deferred (capacity #${newDeferCount}): ${errorMsg}`,
    brainPayload: newPayload,
  } as any);

  itemLog?.info?.("capacity_defer", {
    queueItemId: item.id,
    deferCount: newDeferCount,
    backoffSec: Math.round(backoffMs / 1000),
    nextRetryAt: nextRetryAt.toISOString(),
    ageHours,
    reason: errorMsg,
  });

  if (corrId) {
    traceCorridor.recordTransition(corrId, "deferred", {
      queueItemId: item.id,
      error: errorMsg,
      metadata: {
        reason: "capacity",
        deferCount: newDeferCount,
        backoffSec: Math.round(backoffMs / 1000),
      },
    });
  }
  return "deferred";
}

function isReputationError(error: string): boolean {
  return SMTP_REPUTATION_ERRORS.some(p => p.test(error));
}

function isGreylistError(error: string): boolean {
  return GREYLIST_PATTERNS.some(p => p.test(error));
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let isProcessing = false;
const multiNodeProcessor = new MultiNodeProcessor();

interface BrainPayload {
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
  preferredNodeType?: string;
  metadata?: Record<string, string>;
  callbackUrl?: string;
  priority?: "immediate" | "high" | "normal" | "low";
}

// T-9.5 #3: graceful drain primitives.
let stopRequested = false;
const allTimers: NodeJS.Timeout[] = [];

export function stopBrainQueueWorker(): void {
  stopRequested = true;
  for (const t of allTimers) {
    clearInterval(t);
    clearTimeout(t);
  }
  allTimers.length = 0;
}

export function isBrainQueueWorkerProcessing(): boolean {
  return isProcessing;
}

export function isBrainQueueWorkerStopRequested(): boolean {
  return stopRequested;
}

export function startBrainQueueWorker(): void {
  traceCorridor.init();
  stopRequested = false;
  // T-9.7 round 2: register expected worker — health route treats unbeating
  // brain_worker as stale instead of silently-absent.
  registerExpectedWorker("brain_worker");
  log.info("worker_started", { pollIntervalMs: POLL_INTERVAL_MS, batchSize: BATCH_SIZE, maxConcurrent: MAX_CONCURRENT });

  allTimers.push(setInterval(async () => {
    if (isProcessing || stopRequested) return;
    try {
      isProcessing = true;
      await processBrainQueue();
      // T-9.7 round 2: heartbeat AFTER successful tick (not on entry).
      // A perpetually-erroring loop now correctly fails to refresh.
      recordHeartbeat("brain_worker");
    } catch (error) {
      log.error("poll_error", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      isProcessing = false;
    }
  }, POLL_INTERVAL_MS));

  allTimers.push(setTimeout(async () => {
    if (!isProcessing && !stopRequested) {
      isProcessing = true;
      try {
        await processBrainQueue();
      } catch (error) {
        log.error("initial_run_error", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        isProcessing = false;
      }
    }
  }, 6000));

  allTimers.push(setInterval(async () => {
    try {
      const cutoffMs = 10 * 60 * 1000;
      const cutoff = new Date(Date.now() - cutoffMs);
      const result = await storage.resetStaleProcessingItems(cutoff);
      if (result > 0) {
        log.warn("stale_reaper_ran", { reaped: result, cutoffMinutes: cutoffMs / 60000 });
      }
    } catch (err) {
      log.error("stale_reaper_error", { error: err instanceof Error ? err.message : String(err) });
    }
  }, 3 * 60 * 1000));

  // Audit Wave-7 F8 (2026-05-05): `postsuper -d ALL deferred` literally
  // deletes EVERY message in postfix's deferred queue — including legitimate
  // retries that postfix would have delivered on its own. Originally added
  // to clear stuck queues during a backlog incident, but running it on a
  // 2-hour timer permanently destroys legitimate retry traffic.
  //
  // Behavior is now opt-in via POSTFIX_DEFERRED_AUTOFLUSH=true. With the
  // env var unset (the default), the cron is a no-op; operators can still
  // run `postsuper -d ALL deferred` manually during incidents.
  const POSTFIX_DEFERRED_AUTOFLUSH = process.env.POSTFIX_DEFERRED_AUTOFLUSH === "true";
  if (POSTFIX_DEFERRED_AUTOFLUSH) {
    log.warn("postfix_deferred_autoflush_enabled", {
      note: "POSTFIX_DEFERRED_AUTOFLUSH=true — postfix deferred queue will be wiped every 2h. This destroys legitimate retry traffic.",
    });
    const DEFERRED_FLUSH_INTERVAL = 2 * 60 * 60 * 1000;
    allTimers.push(setInterval(() => {
      flushPostfixDeferred();
    }, DEFERRED_FLUSH_INTERVAL));
    allTimers.push(setTimeout(() => {
      if (!stopRequested) flushPostfixDeferred();
    }, 60_000));
  }
}

function flushPostfixDeferred(): void {
  exec("sudo postsuper -d ALL deferred 2>&1", (error, stdout) => {
    if (error) {
      log.warn("postfix_deferred_flush_failed", { error: error.message });
      return;
    }
    const deletedMatch = stdout.match(/Deleted:\s+(\d+)/);
    const deletedCount = deletedMatch ? parseInt(deletedMatch[1], 10) : 0;
    if (deletedCount > 0) {
      log.info("postfix_deferred_flushed", { deleted: deletedCount });
    }
  });
}

function getRecipientIsp(email: string): string {
  const domain = email.split("@")[1]?.toLowerCase() || "";
  if (["gmail.com", "googlemail.com"].includes(domain)) return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com", "outlook.de", "outlook.fr", "outlook.co.uk", "outlook.com.br"].includes(domain)) return "outlook";
  if (["yahoo.com", "yahoo.com.br", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "ymail.com", "rocketmail.com", "yahoo.ca"].includes(domain)) return "yahoo";
  if (["aol.com", "aol.co.uk", "aol.de"].includes(domain)) return "aol";
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud";
  if (["gmx.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch", "web.de"].includes(domain)) return "gmx";
  if (["protonmail.com", "proton.me", "pm.me"].includes(domain)) return "proton";
  if (["mail.ru", "inbox.ru", "bk.ru", "list.ru"].includes(domain)) return "mailru";
  if (["uol.com.br", "bol.com.br"].includes(domain)) return "uol";
  return "other";
}

function interleaveByIsp(items: SendQueue[]): SendQueue[] {
  const ispBuckets: Map<string, SendQueue[]> = new Map();
  for (const item of items) {
    const payload = item.brainPayload as unknown as BrainPayload;
    const isp = payload?.recipientEmail ? getRecipientIsp(payload.recipientEmail) : "other";
    if (!ispBuckets.has(isp)) ispBuckets.set(isp, []);
    ispBuckets.get(isp)!.push(item);
  }

  const result: SendQueue[] = [];
  const bucketArrays = Array.from(ispBuckets.values());
  let maxLen = 0;
  for (const b of bucketArrays) maxLen = Math.max(maxLen, b.length);
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of bucketArrays) {
      if (i < bucket.length) result.push(bucket[i]);
    }
  }
  return result;
}

let warmupPhaseCache: { active: boolean; checkedAt: number } = { active: false, checkedAt: 0 };
const WARMUP_PHASE_CACHE_TTL = 60_000;

async function isWarmupPhaseActive(): Promise<boolean> {
  if (Date.now() - warmupPhaseCache.checkedAt < WARMUP_PHASE_CACHE_TTL) {
    return warmupPhaseCache.active;
  }
  try {
    const allNodes = await storage.getNodes();
    const active = allNodes.some(n => n.status === "active" && n.warmupEnabled && (n.warmupDay || 1) <= 14);
    warmupPhaseCache = { active, checkedAt: Date.now() };
    return active;
  } catch {
    return warmupPhaseCache.active;
  }
}

async function processBrainQueue(): Promise<void> {
  const items = await storage.claimQueueItems("brain_api", BATCH_SIZE, true);
  if (items.length === 0) {
    // T-9.7 round 2: empty-queue tick IS a successful tick (nothing to do).
    // Beat here so an idle worker doesn't trip stale alarms.
    recordHeartbeat("brain_worker");
    return;
  }

  const warmupActive = await isWarmupPhaseActive();
  let orderedItems = items;

  if (warmupActive) {
    orderedItems = [...items].sort((a, b) => {
      const payloadA = a.brainPayload as unknown as BrainPayload;
      const payloadB = b.brainPayload as unknown as BrainPayload;
      const scoreA = payloadA?.engagementScore ?? 0;
      const scoreB = payloadB?.engagementScore ?? 0;
      return scoreB - scoreA;
    });

    orderedItems = interleaveByIsp(orderedItems);

    log.info("warmup_batch_ordered", {
      count: orderedItems.length,
      warmupPhase: true,
      topEngagement: (orderedItems[0]?.brainPayload as unknown as BrainPayload)?.engagementScore ?? 0,
    });
  }

  log.info("batch_start", { count: orderedItems.length, warmupOrdered: warmupActive });

  let sent = 0;
  let failed = 0;
  let throttled = 0;

  for (let i = 0; i < orderedItems.length; i += MAX_CONCURRENT) {
    const chunk = orderedItems.slice(i, i + MAX_CONCURRENT);
    const results = await Promise.allSettled(
      chunk.map((item, idx) =>
        sleep(idx * STAGGER_DELAY_MS).then(() => processQueueItem(item))
      )
    );

    for (const r of results) {
      if (r.status === "fulfilled") {
        if (r.value === true) sent++;
        else if (r.value === "throttled") throttled++;
        else failed++;
      } else {
        failed++;
      }
    }

    if (i + MAX_CONCURRENT < orderedItems.length && sent > 0) {
      await sleep(300);
    }
  }

  if (sent > 0 || failed > 0 || throttled > 0) {
    log.info("batch_complete", { sent, failed, throttled, total: orderedItems.length });
  }
}

async function processQueueItem(item: SendQueue): Promise<boolean | "throttled"> {
  const payload = item.brainPayload as unknown as BrainPayload;
  const corrId = item.correlationId || undefined;
  const itemLog = log.child({ correlationId: corrId, queueItemId: item.id } as any);
  const enqueuedAt = item.createdAt ? new Date(item.createdAt).getTime() : 0;

  if (corrId) {
    traceCorridor.recordTransition(corrId, "processing", {
      queueItemId: item.id,
      campaignId: item.campaignId || undefined,
    });
  }

  if (!payload || !payload.recipientEmail) {
    itemLog.error("missing_payload", { error: "Missing brain payload data" });
    await storage.updateQueueItem(item.id, {
      status: "failed",
      error: "Missing brain payload data",
    });
    if (corrId) {
      traceCorridor.recordTransition(corrId, "failed", {
        queueItemId: item.id,
        error: "Missing brain payload data",
      });
    }
    return false;
  }

  const domainSuppressed = await storage.isEmailDomainSuppressed(payload.recipientEmail);
  if (domainSuppressed) {
    itemLog.warn("domain_suppressed", { recipient: payload.recipientEmail });
    await storage.updateQueueItem(item.id, { status: "failed", error: "Recipient domain is suppressed" });
    if (corrId) traceCorridor.recordTransition(corrId, "failed", { queueItemId: item.id, error: "Domain suppressed" });
    if (payload.callbackUrl) {
      notifyBrainCallback(payload.callbackUrl, {
        eventType: "suppressed", email: payload.recipientEmail, contactId: payload.contactId,
        campaignId: payload.campaignId, correlationId: corrId, reason: "domain_suppressed", timestamp: new Date().toISOString(),
      });
    }
    return false;
  }

  const emailSuppression = await storage.getSuppression(payload.recipientEmail.toLowerCase());
  if (emailSuppression) {
    const itemPriority = item.priority || payload.priority;
    const isHighPri = itemPriority === "high";
    const isEngagementSunset = emailSuppression.reason === "engagement_sunset";

    if (isHighPri && isEngagementSunset) {
      itemLog.info("high_priority_suppression_bypass", {
        recipient: payload.recipientEmail,
        suppressionReason: emailSuppression.reason,
        priority: itemPriority,
        reason: "High priority bypasses engagement_sunset suppression",
      });
    } else {
      const isGlobalBlock = emailSuppression.isGlobal || ["bounce", "complaint"].includes(emailSuppression.reason || "");
      const isBrandMatch = !emailSuppression.isGlobal && emailSuppression.brandId === payload.brandId;
      
      if (isGlobalBlock || isBrandMatch) {
        const reason = isGlobalBlock ? `globally_suppressed (${emailSuppression.reason})` : `brand_unsubscribed (brand ${payload.brandId})`;
        itemLog.warn("suppressed", { recipient: payload.recipientEmail, reason, global: isGlobalBlock });
        await storage.updateQueueItem(item.id, { status: "failed", error: `Recipient suppressed: ${reason}` });
        if (corrId) traceCorridor.recordTransition(corrId, "failed", { queueItemId: item.id, error: reason });
        if (payload.callbackUrl) {
          notifyBrainCallback(payload.callbackUrl, {
            eventType: isGlobalBlock ? "suppressed" : "brand_unsubscribed",
            email: payload.recipientEmail, contactId: payload.contactId, campaignId: payload.campaignId,
            brandId: payload.brandId, correlationId: corrId, reason, timestamp: new Date().toISOString(),
          });
        }
        return false;
      }
    }
  }

  const isHighPriority = item.priority === "high" || payload.priority === "high";

  // Compliance checks (engagement sunset, brand unsubscribe) must run against
  // the AUTHORITATIVE queue-row contact id, not brainPayload.contactId: intake
  // resolution may have remapped or auto-created the contact (Brain sync lag),
  // and rows enqueued before the payload-stamping fix can still carry Brain's
  // original — unknown or stale — id, which would silently bypass these gates.
  const complianceContactId = item.contactId ?? payload.contactId;

  if (complianceContactId && !isHighPriority) {
    const sunsetResult = await checkEngagementSunset(complianceContactId, payload.recipientEmail);
    if (sunsetResult.shouldSuppress) {
      itemLog.warn("engagement_sunset_suppressed", {
        recipient: payload.recipientEmail,
        contactId: complianceContactId,
        reason: sunsetResult.reason,
      });
      await storage.updateQueueItem(item.id, { status: "failed", error: `Engagement sunset: ${sunsetResult.reason}` });
      if (corrId) traceCorridor.recordTransition(corrId, "failed", { queueItemId: item.id, error: sunsetResult.reason });
      if (payload.callbackUrl) {
        notifyBrainCallback(payload.callbackUrl, {
          eventType: "suppressed", email: payload.recipientEmail, contactId: payload.contactId,
          campaignId: payload.campaignId, correlationId: corrId, reason: sunsetResult.reason, timestamp: new Date().toISOString(),
        });
      }
      return false;
    }
  } else if (isHighPriority && complianceContactId) {
    itemLog.info("high_priority_sunset_bypass", {
      recipient: payload.recipientEmail,
      contactId: complianceContactId,
      priority: item.priority || payload.priority,
      reason: "High priority items bypass engagement sunset check",
    });
  }

  if (payload.renderedHtml) {
    const recipientDomainForContent = payload.recipientEmail?.split("@")[1]?.toLowerCase() || "";
    const isGmailRecipient = recipientDomainForContent === "gmail.com" || recipientDomainForContent === "googlemail.com";

    if (isGmailRecipient) {
      const gmailResult = hardenForGmail(payload.renderedHtml, payload.renderedSubject || "");
      if (gmailResult.modified) {
        payload.renderedHtml = gmailResult.html;
        payload.renderedSubject = gmailResult.subject;
        itemLog.info("gmail_content_hardened", {
          recipient: payload.recipientEmail,
          changes: gmailResult.changes,
        });
      }
    }

    const contentScore = scoreContentQuality(payload.renderedHtml, payload.renderedSubject || "");
    if (contentScore.score < 3) {
      itemLog.warn("low_content_quality", {
        recipient: payload.recipientEmail,
        score: contentScore.score,
        issues: contentScore.issues,
      });
    }
    if (corrId) {
      traceCorridor.recordTransition(corrId, "content_scored", {
        queueItemId: item.id,
        metadata: { score: contentScore.score, issues: contentScore.issues } as any,
      });
    }
  }

  if (payload.brandId && complianceContactId) {
    const brandUnsub = await storage.isContactUnsubscribedFromBrand(complianceContactId, payload.brandId);
    if (brandUnsub) {
      itemLog.warn("brand_subscription_blocked", { recipient: payload.recipientEmail, brandId: payload.brandId });
      await storage.updateQueueItem(item.id, { status: "failed", error: `Contact unsubscribed from brand ${payload.brandId}` });
      if (corrId) traceCorridor.recordTransition(corrId, "failed", { queueItemId: item.id, error: `Brand ${payload.brandId} unsubscribed` });
      if (payload.callbackUrl) {
        notifyBrainCallback(payload.callbackUrl, {
          eventType: "brand_unsubscribed", email: payload.recipientEmail, contactId: payload.contactId,
          campaignId: payload.campaignId, brandId: payload.brandId, correlationId: corrId, timestamp: new Date().toISOString(),
        });
      }
      return false;
    }
  }

  const processingStartMs = Date.now();
  const queueLatencyMs = enqueuedAt > 0 ? processingStartMs - enqueuedAt : undefined;
  if (queueLatencyMs && queueLatencyMs > 0) {
    telemetryCollector.recordQueueLatency(queueLatencyMs);
  }

  await storage.updateQueueItem(item.id, { status: "processing" as any });

  try {
    const campaign = item.campaignId ? await storage.getCampaign(item.campaignId) : null;
    if (!campaign) {
      itemLog.error("campaign_not_found", { campaignId: item.campaignId || undefined });
      await storage.updateQueueItem(item.id, {
        status: "failed",
        error: "Campaign not found",
      });
      if (corrId) {
        traceCorridor.recordTransition(corrId, "failed", {
          queueItemId: item.id,
          error: "Campaign not found",
        });
      }
      return false;
    }

    const campaignNodeIds = campaign.nodeIds || [];
    const allDomains = await storage.getDomains();
    const campaignDomainIds = (campaign.domainIds as number[] | undefined);
    const verifiedDomains = allDomains.filter(d => d.dkimStatus === "verified" || d.spfStatus === "verified");

    const burnedDomainIds = new Set(
      allDomains.filter(d =>
        d.warmupStatus === "burned" ||
        d.warmupStatus === "quarantined" ||
        d.dkimStatus === "disabled" ||
        (d.hardDailyLimit ?? 0) <= 0
      ).map(d => d.id)
    );

    let domainIds: number[];
    if (campaignDomainIds && campaignDomainIds.length > 0) {
      domainIds = campaignDomainIds.filter(id => !burnedDomainIds.has(id));
    } else if (campaign.domainId && !burnedDomainIds.has(campaign.domainId)) {
      domainIds = [campaign.domainId];
    } else if (verifiedDomains.length > 0) {
      domainIds = verifiedDomains.filter(d => !burnedDomainIds.has(d.id)).map(d => d.id);
    } else {
      domainIds = allDomains.filter(d => !burnedDomainIds.has(d.id)).map(d => d.id);
    }
    if (domainIds.length === 0) {
      domainIds = verifiedDomains.filter(d => !burnedDomainIds.has(d.id)).map(d => d.id);
    }

    let nodeIds = campaignNodeIds;
    const allNodes = await storage.getNodes();
    if (nodeIds.length === 0) {
      nodeIds = allNodes.filter(n => n.status === "active").map(n => n.id);
    } else {
      const warmupNodes = allNodes.filter(n => n.status === "active" && n.warmupEnabled && !nodeIds.includes(n.id));
      if (warmupNodes.length > 0) {
        nodeIds = [...nodeIds, ...warmupNodes.map(n => n.id)];
      }
    }

    const recipientDomain = payload.recipientEmail?.split("@")[1]?.toLowerCase();
    if (recipientDomain) {
      try {
        const routingRules = await getCachedRoutingRules();
        const enabledRules = routingRules
          .filter(r => r.isEnabled)
          .sort((a, b) => (b.priority || 0) - (a.priority || 0));

        for (const rule of enabledRules) {
          const conditions = rule.conditions as Array<{ field: string; operator: string; value: string }>;
          if (!conditions || conditions.length === 0) continue;

          let ruleMatches = true;
          for (const cond of conditions) {
            if (cond.field === "domain" && cond.operator === "equals") {
              if (recipientDomain !== cond.value.toLowerCase()) {
                ruleMatches = false;
                break;
              }
            } else if (cond.field === "domain" && cond.operator === "contains") {
              if (!recipientDomain.includes(cond.value.toLowerCase())) {
                ruleMatches = false;
                break;
              }
            } else if (cond.field === "country" && cond.operator === "equals") {
              const contactCountry = (payload as any).country || "";
              if (contactCountry.toLowerCase() !== cond.value.toLowerCase()) {
                ruleMatches = false;
                break;
              }
            }
          }

          if (ruleMatches) {
            const action = rule.actions as { type: string; providerTypes?: string[]; nodeIds?: number[] };
            if (action.type === "use_provider" && action.providerTypes && action.providerTypes.length > 0) {
              const allowedTypes = new Set(action.providerTypes);
              const originalPool = nodeIds.length;
              const filteredNodeIds = nodeIds.filter(nid => {
                const node = allNodes.find(n => n.id === nid);
                return node && allowedTypes.has(node.type);
              });
              // S2 (2026-05-07): warn loudly when a routing rule
              // collapses the dispatcher's node pool. This is the
              // single failure mode that caused the 2026-05 SES-
              // starvation incident (rules 16+17 forced 100% of
              // Gmail traffic onto Mailgun's 5k/d cap while SES's
              // 40k/d sat at 0.4% utilization). The dispatcher's
              // capacity-weighted code at multi-node-processor.ts
              // :1975-1997/2028-2050 cannot help if it never sees
              // multiple options. WARN at <2 (single point of
              // failure) and ERROR at 0 (rule effectively drops the
              // send to nowhere — currently silently NOT applied
              // because of the `> 0` guard).
              if (filteredNodeIds.length === 0 && originalPool > 0) {
                log.error("routing_rule_pool_emptied", {
                  ruleId: rule.id,
                  ruleName: rule.name,
                  recipientDomain,
                  originalPool,
                  allowedProviders: action.providerTypes,
                  hint: "Rule matched but no allowed providers are active. Rule was NOT applied (fallback to original pool). Check provider availability or rule scope.",
                });
              } else if (filteredNodeIds.length < 2 && originalPool >= 2) {
                log.warn("routing_rule_pool_collapsed", {
                  ruleId: rule.id,
                  ruleName: rule.name,
                  recipientDomain,
                  originalPool,
                  filteredPool: filteredNodeIds.length,
                  allowedProviders: action.providerTypes,
                  hint: "Rule reduced multi-provider pool to a single point of failure. Capacity-weighted dispatch will not balance load.",
                });
              }
              if (filteredNodeIds.length > 0) {
                log.info("routing_rule_applied", {
                  ruleId: rule.id,
                  ruleName: rule.name,
                  recipientDomain,
                  originalNodes: nodeIds.length,
                  filteredNodes: filteredNodeIds.length,
                  allowedProviders: action.providerTypes,
                });
                nodeIds = filteredNodeIds;
                try {
                  await storage.updateRoutingRule(rule.id, {
                    matchesCount: (rule.matchesCount || 0) + 1,
                    lastMatchedAt: new Date(),
                  });
                } catch (e) { log.warn("routing_rule_stats_update_failed", { ruleId: rule.id, error: e instanceof Error ? e.message : String(e) }); }
              }
            } else if (action.type === "use_node" && action.nodeIds && action.nodeIds.length > 0) {
              const allowedNodeSet = new Set(action.nodeIds);
              const originalPool = nodeIds.length;
              const filteredNodeIds = nodeIds.filter(nid => allowedNodeSet.has(nid));
              if (filteredNodeIds.length === 0 && originalPool > 0) {
                log.error("routing_rule_pool_emptied", {
                  ruleId: rule.id,
                  ruleName: rule.name,
                  recipientDomain,
                  originalPool,
                  allowedNodeIds: action.nodeIds,
                  hint: "use_node rule matched but none of the allowed nodes are in the dispatcher's pool. Rule was NOT applied.",
                });
              } else if (filteredNodeIds.length < 2 && originalPool >= 2) {
                log.warn("routing_rule_pool_collapsed", {
                  ruleId: rule.id,
                  ruleName: rule.name,
                  recipientDomain,
                  originalPool,
                  filteredPool: filteredNodeIds.length,
                  allowedNodeIds: action.nodeIds,
                });
              }
              if (filteredNodeIds.length > 0) {
                nodeIds = filteredNodeIds;
                try {
                  await storage.updateRoutingRule(rule.id, {
                    matchesCount: (rule.matchesCount || 0) + 1,
                    lastMatchedAt: new Date(),
                  });
                } catch (e) { log.warn("routing_rule_stats_update_failed", { ruleId: rule.id, error: e instanceof Error ? e.message : String(e) }); }
              }
            }
            break;
          }
        }
      } catch (err) {
        log.error("routing_rules_eval_error", { error: err instanceof Error ? err.message : String(err) });
      }
    }

    let result = await multiNodeProcessor.deliverFromBrain(payload as any, nodeIds, domainIds, item.correlationId || undefined);

    if (!result.success && isReputationError(result.error || "")) {
      const failedNodeId = result.nodeId;
      const failedNodeType = failedNodeId ? (await storage.getNode(failedNodeId))?.type : null;

      if (failedNodeType === "smtp") {
        const allNodes = await storage.getNodes();
        const campaignAllowed = new Set(campaignNodeIds);
        const apiNodes = allNodes
          .filter(n => n.status === "active" && (n.type === "ses" || n.type === "mailgun"))
          .filter(n => campaignAllowed.size === 0 || campaignAllowed.has(n.id));
        const fallbackNodeIds = apiNodes.map(n => n.id);

        if (fallbackNodeIds.length > 0) {
          itemLog.info("reputation_failover", {
            recipient: payload.recipientEmail,
            failedNodeId,
            failedNodeType,
            fallbackNodes: fallbackNodeIds,
            reason: result.error,
          });
          result = await multiNodeProcessor.deliverFromBrain(payload as any, fallbackNodeIds, domainIds, item.correlationId || undefined);
        }
      }
    }

    if (!result.success && campaignNodeIds.length > 0 && isThrottleError(result.error || "")) {
      const allNodes = await storage.getNodes();
      const fallbackNodeIds = allNodes
        .filter(n => n.status === "active" && !campaignNodeIds.includes(n.id))
        .map(n => n.id);

      if (fallbackNodeIds.length > 0) {
        itemLog.info("overflow_fallback", {
          recipient: payload.recipientEmail,
          originalNodes: campaignNodeIds,
          fallbackNodes: fallbackNodeIds,
          reason: result.error,
        });
        result = await multiNodeProcessor.deliverFromBrain(payload as any, fallbackNodeIds, domainIds, item.correlationId || undefined);
      }
    }

    if (result.success) {
      const sentNode = result.nodeId ? await storage.getNode(result.nodeId) : null;
      const providerName = sentNode?.type || null;
      const durationMs = Date.now() - processingStartMs;

      const now = new Date();
      const isSmtpDelivery = providerName === "smtp";

      // B-DISPATCH-1.1 (2026-05-22): unify the 3-write sequence (queue flip
      // + campaigns.sent_count + campaigns.delivered_count) into ONE atomic
      // CTE via finalizeSent. Pre-fix, a crash between updateQueueItem and
      // the pool.query bumps could permanently desync campaigns.sent_count
      // / delivered_count from the actual queue state — the same failure
      // mode the multi-node-processor and email-sender paths fixed in
      // B-DISPATCH-1, missed for brain-queue-worker by the original sweep.
      const { finalizeSent } = await import("./dispatch-finalizer");
      // Architect-corrected (B-AUDIT-2026-05-22 round 2): do NOT swallow
      // finalizeSent errors here. The pre-fix shape conflated "finalizer
      // threw" with "rowsAffected===0 idempotent noop" and returned `true`
      // in both cases, which would report a send as successful while the
      // queue row was still in `processing` and counters/events were
      // untouched. Letting the error bubble routes to the outer try/catch
      // in handleQueueItem (see catch at end of processItem), which marks
      // the row failed with proper failure_class stamping + retry policy.
      const settlement = await finalizeSent({
        queueItemId: item.id,
        alsoMarkDelivered: isSmtpDelivery,
        sentAt: now,
        nodeId: result.nodeId || null,
        providerMessageId: result.messageId || null,
        providerName,
        sendingDomainId: (result as any).domainId || null,
        attempts: (item.attempts || 0) + 1,
      });
      if (settlement.rowsAffected === 0) {
        // True idempotency path: the row was already settled (concurrent
        // claim, webhook beat us, etc.). Skip event writes and counter side
        // effects to preserve at-most-once semantics. This branch ONLY runs
        // after a successful query confirms the no-op.
        itemLog.info("finalize_sent_noop", { queueItemId: item.id, campaignId: item.campaignId || undefined });
        return true;
      }

      try {
        // T-H2: pull the optional final-HTML hash sample computed in
        // deliverFromBrain() (only present for ~1% of sends) and persist it
        // in events.meta — gives forensics without storing full payloads.
        const finalHtmlSha256 = (payload as any).__finalHtmlSha256 as string | undefined;
        const sentMeta: Record<string, unknown> = {
          source: "brain_api",
          correlationId: item.correlationId || undefined,
          recipientEmail: payload.recipientEmail,
        };
        if (finalHtmlSha256) sentMeta.final_html_sha256 = finalHtmlSha256;
        await storage.createEvent({
          eventType: "sent",
          contactId: item.contactId,
          campaignId: item.campaignId,
          sendQueueId: item.id,
          nodeId: result.nodeId || null,
          sendingDomainId: result.domainId || null,
          provider: providerName,
          timestamp: now,
          meta: sentMeta,
        });
        if (isSmtpDelivery) {
          await storage.createEvent({
            eventType: "delivered",
            contactId: item.contactId,
            campaignId: item.campaignId,
            sendQueueId: item.id,
            nodeId: result.nodeId || null,
            sendingDomainId: result.domainId || null,
            provider: providerName,
            timestamp: now,
            meta: { source: "brain_api_smtp_inline", correlationId: item.correlationId || undefined },
          });
        }
      } catch (evtErr) {
        itemLog.warn("event_create_failed", { error: evtErr instanceof Error ? evtErr.message : String(evtErr) });
      }

      await storage.resetBounceTracking(payload.recipientEmail);

      if (corrId) {
        traceCorridor.recordTransition(corrId, "sent", {
          queueItemId: item.id,
          campaignId: item.campaignId || undefined,
          nodeId: result.nodeId || undefined,
          provider: providerName || undefined,
          durationMs,
          metadata: { messageId: result.messageId || undefined, queueLatencyMs },
        });
      }

      itemLog.info("sent", {
        recipient: payload.recipientEmail,
        nodeId: result.nodeId,
        provider: providerName || undefined,
        durationMs,
        queueLatencyMs,
        attempt: (item.attempts || 0) + 1,
      });
      return true;
    } else {
      const errorMsg = result.error || "Unknown";

      if (isThrottleError(errorMsg)) {
        // P1: capacity-defer-aware throttle handling. In `enforce` mode this
        // bumps scheduled_send_time and returns; in `log` mode it logs the
        // hypothetical and falls through to legacy 10-retry-then-fail; in
        // `off` mode it skips entirely.
        const deferOutcome = await handleCapacityDeferral(item, errorMsg, itemLog, corrId);
        if (deferOutcome === "deferred") return "throttled";
        if (deferOutcome === "expired") return false;
        // deferOutcome === "fallthrough": legacy behavior (preserved for
        // rollback / log mode). DO NOT remove until CAPACITY_DEFER_MODE=enforce
        // has soaked in production.
        const throttleAttempts = (item.attempts || 0) + 1;
        itemLog.info("throttled_requeue", {
          recipient: payload.recipientEmail,
          error: errorMsg,
          attempt: throttleAttempts,
        });
        if (throttleAttempts >= 10) {
          await storage.updateQueueItem(item.id, {
            status: "failed",
            error: `Throttled ${throttleAttempts} times: ${errorMsg}`,
            attempts: throttleAttempts,
          });
          if (corrId) traceCorridor.recordTransition(corrId, "failed", { queueItemId: item.id, error: `Max throttle retries (${throttleAttempts})` });
          return false;
        }
        await storage.updateQueueItem(item.id, {
          status: "queued",
          error: `Throttled: ${errorMsg}`,
          attempts: throttleAttempts,
        });
        if (corrId) {
          traceCorridor.recordTransition(corrId, "deferred", {
            queueItemId: item.id,
            error: errorMsg,
            metadata: { reason: "isp_throttle" },
          });
        }
        return "throttled";
      }

      if (isGreylistError(errorMsg) && result.nodeId) {
        const greylistCooloffUntil = new Date(Date.now() + GREYLIST_IP_PAUSE_MS);
        await storage.updateNode(result.nodeId, { cooloffUntil: greylistCooloffUntil });
        itemLog.warn("greylisted_ip_paused", {
          recipient: payload.recipientEmail,
          nodeId: result.nodeId,
          error: errorMsg,
          pauseHours: 4,
          cooloffUntil: greylistCooloffUntil.toISOString(),
        });
        await storage.updateQueueItem(item.id, {
          status: "queued",
          error: `Greylisted: ${errorMsg} - IP paused 4h, deferred retry`,
          attempts: (item.attempts || 0) + 1,
        });
        if (corrId) {
          traceCorridor.recordTransition(corrId, "deferred", {
            queueItemId: item.id,
            nodeId: result.nodeId,
            error: errorMsg,
            metadata: { reason: "greylisted", pauseHours: 4 },
          });
        }
        if (payload.callbackUrl) {
          notifyBrainCallback(payload.callbackUrl, {
            eventType: "greylisted",
            email: payload.recipientEmail,
            contactId: payload.contactId,
            campaignId: payload.campaignId,
            correlationId: corrId,
            nodeId: result.nodeId,
            error: errorMsg,
            pauseHours: 4,
            timestamp: new Date().toISOString(),
          });
        }
        return "throttled";
      }

      const newAttempts = (item.attempts || 0) + 1;
      const maxAttempts = 5;

      const { bounceClassifier } = await import("./bounce-classifier");
      const bounceResult = bounceClassifier.classify(errorMsg);
      const isHardBounce = bounceResult.shouldSuppress;

      if (isHardBounce) {
        try {
          await storage.createSuppression({
            email: payload.recipientEmail.toLowerCase(),
            reason: "bounce",
            source: "brain-worker-hard-bounce",
            isGlobal: true,
          });
        } catch (e) { itemLog.warn("hard_bounce_suppression_insert_failed", { recipient: payload.recipientEmail, error: e instanceof Error ? e.message : String(e) }); }
        itemLog.warn("hard_bounce_suppressed", { recipient: payload.recipientEmail, error: errorMsg });

        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: `Hard bounce: ${errorMsg}`,
          attempts: newAttempts,
          nodeId: result.nodeId || undefined,
        });
        if (corrId) {
          traceCorridor.recordTransition(corrId, "failed", {
            queueItemId: item.id, error: errorMsg,
          });
        }
        if (payload.callbackUrl) {
          notifyBrainCallback(payload.callbackUrl, {
            eventType: "hard_bounce",
            email: payload.recipientEmail,
            contactId: payload.contactId,
            campaignId: payload.campaignId,
            correlationId: corrId,
            error: errorMsg,
            nodeId: result.nodeId,
            timestamp: new Date().toISOString(),
          });
        }
        return false;
      }

      try {
        const tracking = await storage.incrementSoftBounce(payload.recipientEmail, errorMsg);
        // P0-5 / Audit Wave-7 F10 (2026-05-05): Industry-standard threshold
        // (was 3 — too aggressive, suppressed 21K contacts). Soft bounces include
        // greylisting, temporary mailbox-full, ESP rate-limit — should not be terminal
        // until 5 consecutive failures across multiple sends. The constant is now
        // imported from server/utils/bounce-thresholds.ts so all four soft-bounce
        // escalation sites (mailgun/sendgrid/ses webhooks + multi-node-processor)
        // share a single source of truth.
        if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_ESCALATION_THRESHOLD && !tracking.escalatedToGsl) {
          await storage.escalateBounceToGsl(payload.recipientEmail);
          itemLog.warn("soft_bounce_escalated", { recipient: payload.recipientEmail, bounces: tracking.consecutiveSoftBounces, threshold: SOFT_BOUNCE_ESCALATION_THRESHOLD });

          if (payload.callbackUrl) {
            notifyBrainCallback(payload.callbackUrl, {
              eventType: "soft_bounce_escalated",
              email: payload.recipientEmail,
              contactId: payload.contactId,
              campaignId: payload.campaignId,
              correlationId: corrId,
              consecutiveBounces: tracking.consecutiveSoftBounces,
              timestamp: new Date().toISOString(),
            });
          }
        }
      } catch (bounceErr) {
        itemLog.warn("bounce_tracking_failed", { error: bounceErr instanceof Error ? bounceErr.message : String(bounceErr) });
      }

      if (newAttempts >= maxAttempts) {
        const durationMs = Date.now() - processingStartMs;
        itemLog.error("max_attempts_exhausted", {
          recipient: payload.recipientEmail,
          attempt: newAttempts,
          error: errorMsg,
          nodeId: result.nodeId,
          durationMs,
        });
        telemetryCollector.recordError("brain-worker", errorMsg, result.nodeId, item.correlationId || undefined);
        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: errorMsg,
          attempts: newAttempts,
          nodeId: result.nodeId || undefined,
        });
        if (corrId) {
          traceCorridor.recordTransition(corrId, "failed", {
            queueItemId: item.id,
            nodeId: result.nodeId || undefined,
            error: errorMsg,
            durationMs,
          });
        }

        if (payload.callbackUrl) {
          notifyBrainCallback(payload.callbackUrl, {
            eventType: "delivery_failed",
            email: payload.recipientEmail,
            contactId: payload.contactId,
            campaignId: payload.campaignId,
            correlationId: corrId,
            error: errorMsg,
            attempts: newAttempts,
            timestamp: new Date().toISOString(),
          });
        }
      } else {
        // F-0b: Terminal-error classification — these errors are PERMANENT and must not retry.
        // Without this guard, the brain-worker requeues UNRENDERED_TEMPLATE_TOKEN, suppression,
        // and content-filter rejections forever, burning CPU and reputation.
        const TERMINAL_ERROR_PATTERNS = [
          "UNRENDERED_TEMPLATE_TOKEN",
          "Recipient suppressed",
          "Content filtered",
          "globally_suppressed",
          "engagement_sunset",
          "Engagement sunset",
          "Invalid payload",
          "Campaign not found",
          "DOMAIN_NOT_FOUND",
          "Brain payload missing",
        ];
        const isTerminal = TERMINAL_ERROR_PATTERNS.some(pat => errorMsg.includes(pat));
        if (isTerminal) {
          itemLog.error("terminal_error_no_retry", {
            recipient: payload.recipientEmail,
            attempt: newAttempts,
            error: errorMsg,
            nodeId: result.nodeId,
            classification: "TERMINAL",
          });
          telemetryCollector.recordError("brain-worker-terminal", errorMsg, result.nodeId, item.correlationId || undefined);
          await storage.updateQueueItem(item.id, {
            status: "failed",
            error: errorMsg,
            attempts: newAttempts,
            nodeId: result.nodeId || undefined,
          });
          if (corrId) {
            traceCorridor.recordTransition(corrId, "failed", {
              queueItemId: item.id,
              nodeId: result.nodeId || undefined,
              error: errorMsg,
              metadata: { attempt: newAttempts, terminal: true },
            });
          }
          if (payload.callbackUrl) {
            notifyBrainCallback(payload.callbackUrl, {
              eventType: "delivery_failed",
              email: payload.recipientEmail,
              contactId: payload.contactId,
              campaignId: payload.campaignId,
              correlationId: corrId,
              error: errorMsg,
              attempts: newAttempts,
              terminal: true,
              timestamp: new Date().toISOString(),
            });
          }
          return false;
        }

        itemLog.warn("retry_scheduled", {
          recipient: payload.recipientEmail,
          attempt: newAttempts,
          error: errorMsg,
          nodeId: result.nodeId,
        });
        telemetryCollector.recordError("brain-worker-retry", errorMsg, result.nodeId, item.correlationId || undefined);
        await storage.updateQueueItem(item.id, {
          status: "queued",
          error: errorMsg + " - retrying",
          attempts: newAttempts,
        });
        if (corrId) {
          traceCorridor.recordTransition(corrId, "deferred", {
            queueItemId: item.id,
            nodeId: result.nodeId || undefined,
            error: errorMsg,
            metadata: { attempt: newAttempts },
          });
        }
      }
      return false;
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    const newAttempts = (item.attempts || 0) + 1;

    itemLog.error("exception", {
      recipient: payload.recipientEmail,
      attempt: newAttempts,
      error: errorMsg,
      durationMs: Date.now() - processingStartMs,
    });
    telemetryCollector.recordError("brain-worker-exception", errorMsg, undefined, item.correlationId || undefined);
    const maxAttemptsForException = 5;
    await storage.updateQueueItem(item.id, {
      status: newAttempts >= maxAttemptsForException ? "failed" : "queued",
      error: errorMsg,
      attempts: newAttempts,
    });
    if (corrId) {
      traceCorridor.recordTransition(corrId, newAttempts >= maxAttemptsForException ? "failed" : "deferred", {
        queueItemId: item.id,
        error: errorMsg,
        metadata: { attempt: newAttempts },
      });
    }
    return false;
  }
}

export function getBrainQueueStats() {
  return {
    isProcessing,
    pollIntervalMs: POLL_INTERVAL_MS,
    batchSize: BATCH_SIZE,
    maxConcurrent: MAX_CONCURRENT,
  };
}

const sunsetCache: Map<number, { shouldSuppress: boolean; checkedAt: number }> = new Map();
const SUNSET_CACHE_TTL = 600_000;

async function checkEngagementSunset(contactId: number, email: string): Promise<{ shouldSuppress: boolean; reason: string }> {
  const cached = sunsetCache.get(contactId);
  if (cached && Date.now() - cached.checkedAt < SUNSET_CACHE_TTL) {
    if (!cached.shouldSuppress) return { shouldSuppress: false, reason: "" };
    return { shouldSuppress: true, reason: "Consecutive non-open engagement sunset (cached)" };
  }

  try {
    const { pool: dbPool } = await import("../db");

    const consecutiveResult = await dbPool.query(`
      WITH last_engagement AS (
        SELECT COALESCE(MAX(e.timestamp), '1970-01-01'::timestamptz) as last_engaged_at
        FROM events e
        WHERE e.contact_id = $1 
          AND (${GENUINE_ENGAGEMENT_EVENT_SQL})
      ),
      sends_since_engagement AS (
        SELECT COUNT(*) as consecutive_sends
        FROM send_queue sq
        WHERE sq.contact_id = $1 
          AND sq.status IN ('sent','delivered')
          AND sq.sent_at > (SELECT last_engaged_at FROM last_engagement)
      )
      SELECT 
        (SELECT last_engaged_at FROM last_engagement) as last_engaged_at,
        (SELECT consecutive_sends FROM sends_since_engagement) as consecutive_sends,
        (SELECT COUNT(*) FROM send_queue WHERE contact_id = $1 AND status IN ('sent','delivered')) as total_sends,
        (SELECT deposit_count FROM contacts WHERE id = $1) as deposit_count,
        (SELECT created_at FROM contacts WHERE id = $1) as created_at
    `, [contactId]);

    const row = consecutiveResult.rows[0];
    const totalSends = parseInt(row?.total_sends || "0", 10);
    const consecutiveSends = parseInt(row?.consecutive_sends || "0", 10);
    const lastEngagedAt = row?.last_engaged_at ? new Date(row.last_engaged_at) : null;

    const neverEngaged = !lastEngagedAt || lastEngagedAt.getTime() <= 0;

    // DAILY-MATRIX DEPOSITOR 90-DAY NON-BLOCK RULE (see server/utils/depositor-sunset.ts):
    // a depositor (deposit_count >= 1) is exempt from engagement-sunset until 90
    // consecutive days with zero genuine opens. Synthetic / consecutive-send sunset
    // must never block a depositor inside that window.
    const depositCount = parseInt(row?.deposit_count || "0", 10);
    const createdAt = row?.created_at ? new Date(row.created_at) : null;
    if (depositorSunsetExempt({ depositCount, lastEngagedAt, createdAt })) {
      sunsetCache.set(contactId, { shouldSuppress: false, checkedAt: Date.now() });
      return { shouldSuppress: false, reason: "" };
    }

    const THRESHOLD_NEVER_ENGAGED = 15;
    const THRESHOLD_PREVIOUSLY_ENGAGED = 30;

    const threshold = neverEngaged ? THRESHOLD_NEVER_ENGAGED : THRESHOLD_PREVIOUSLY_ENGAGED;

    if (neverEngaged && totalSends < THRESHOLD_NEVER_ENGAGED) {
      sunsetCache.set(contactId, { shouldSuppress: false, checkedAt: Date.now() });
      return { shouldSuppress: false, reason: "" };
    }

    if (!neverEngaged && consecutiveSends < THRESHOLD_PREVIOUSLY_ENGAGED) {
      sunsetCache.set(contactId, { shouldSuppress: false, checkedAt: Date.now() });
      return { shouldSuppress: false, reason: "" };
    }

    if ((neverEngaged && totalSends >= THRESHOLD_NEVER_ENGAGED) || 
        (!neverEngaged && consecutiveSends >= THRESHOLD_PREVIOUSLY_ENGAGED)) {
      sunsetCache.set(contactId, { shouldSuppress: true, checkedAt: Date.now() });

      try {
        await storage.createSuppression({
          email: email.toLowerCase(),
          reason: "engagement_sunset",
          source: "brain-queue-sunset-consecutive",
          isGlobal: true,
        });
      } catch (e) {
      }

      const reason = neverEngaged
        ? `Engagement sunset: ${totalSends} sends, never opened any email`
        : `Engagement sunset: ${consecutiveSends} consecutive sends without open (last opened: ${lastEngagedAt!.toISOString().split('T')[0]}, threshold: ${threshold})`;
      return { shouldSuppress: true, reason };
    }

    sunsetCache.set(contactId, { shouldSuppress: false, checkedAt: Date.now() });
    if (sunsetCache.size > 50000) {
      const entries = [...sunsetCache.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt);
      for (let i = 0; i < 10000; i++) sunsetCache.delete(entries[i][0]);
    }
    return { shouldSuppress: false, reason: "" };
  } catch {
    return { shouldSuppress: false, reason: "" };
  }
}

function scoreContentQuality(html: string, subject: string): { score: number; issues: string[] } {
  const issues: string[] = [];
  let score = 10;

  const textContent = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const textLength = textContent.length;
  const htmlLength = html.length;
  const textRatio = htmlLength > 0 ? textLength / htmlLength : 0;

  if (textRatio < 0.1) {
    issues.push(`Very low text-to-HTML ratio (${(textRatio * 100).toFixed(1)}%) - image-heavy emails trigger spam filters`);
    score -= 3;
  } else if (textRatio < 0.2) {
    issues.push(`Low text-to-HTML ratio (${(textRatio * 100).toFixed(1)}%)`);
    score -= 1;
  }

  const linkMatches = html.match(/<a\s[^>]*href/gi) || [];
  const linkCount = linkMatches.length;

  if (linkCount > 15) {
    issues.push(`Too many links (${linkCount}) - excessive links trigger spam filters`);
    score -= 3;
  } else if (linkCount > 10) {
    issues.push(`High link count (${linkCount})`);
    score -= 1;
  }

  const imgMatches = html.match(/<img\s/gi) || [];
  const imgCount = imgMatches.length;

  if (imgCount > 0 && textLength < 100) {
    issues.push(`Image-only email (${imgCount} images, ${textLength} chars text) - major spam trigger`);
    score -= 3;
  } else if (imgCount > 10) {
    issues.push(`Excessive images (${imgCount})`);
    score -= 1;
  }

  const hasUnsubscribe = /unsubscribe|opt.?out|manage.*preferences/i.test(html);
  if (!hasUnsubscribe) {
    issues.push("No unsubscribe link detected - required by Gmail since Feb 2024");
    score -= 2;
  }

  if (subject.length > 0) {
    const capsRatio = (subject.match(/[A-Z]/g) || []).length / subject.length;
    if (capsRatio > 0.6 && subject.length > 5) {
      issues.push(`Subject line is mostly CAPS (${(capsRatio * 100).toFixed(0)}%) - triggers spam filters`);
      score -= 2;
    }

    const spamTriggers = /free\s+(money|cash|gift)|act\s+now|limited\s+time|click\s+here|winner|congratulations|urgent/i;
    if (spamTriggers.test(subject)) {
      issues.push("Subject contains spam trigger words");
      score -= 1;
    }

    const emojiPattern = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F000}-\u{1F02F}\u{1F0A0}-\u{1F0FF}]/gu;
    const emojiCount = (subject.match(emojiPattern) || []).length;
    if (emojiCount > 2) {
      issues.push(`Subject has ${emojiCount} emojis - excessive emojis trigger Gmail spam filters`);
      score -= 2;
    } else if (emojiCount > 0) {
      issues.push(`Subject has ${emojiCount} emoji(s) - emojis can reduce deliverability with strict ISPs`);
      score -= 0.5;
    }

    if (subject.length > 78) {
      issues.push(`Subject line too long (${subject.length} chars) - may be truncated, hurts open rate`);
      score -= 1;
    }

    if (/^(re:|fw:|fwd:)/i.test(subject)) {
      issues.push("Subject uses fake reply/forward prefix - deceptive and penalized by Gmail");
      score -= 2;
    }
  }

  const spamPatterns = /viagra|cialis|lottery|nigerian|prince|wire\s+transfer|western\s+union/i;
  if (spamPatterns.test(textContent)) {
    issues.push("Content contains known spam keywords");
    score -= 3;
  }

  const ctaCount = (html.match(/<a\s[^>]*style=[^>]*(background|btn|button)[^>]*>/gi) || []).length;
  if (ctaCount === 0 && linkCount > 0) {
    issues.push("No styled CTA button detected - plain text links have lower click rates");
  }

  const trackingPixelCount = (html.match(/<img\s[^>]*(1x1|width=['"]1|height=['"]1|display:\s*none)[^>]*>/gi) || []).length;
  if (trackingPixelCount > 2) {
    issues.push(`Multiple tracking pixels (${trackingPixelCount}) - can trigger spam filters`);
    score -= 1;
  }

  return { score: Math.max(0, Math.min(10, score)), issues };
}

function hardenForGmail(html: string, subject: string): { html: string; subject: string; modified: boolean; changes: string[] } {
  const changes: string[] = [];
  let modifiedHtml = html;
  let modifiedSubject = subject;

  const emojiPattern = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F000}-\u{1F02F}\u{1F0A0}-\u{1F0FF}]/gu;
  const emojiCount = (subject.match(emojiPattern) || []).length;
  if (emojiCount > 1) {
    let kept = 0;
    modifiedSubject = subject.replace(emojiPattern, (match) => {
      kept++;
      return kept <= 1 ? match : "";
    });
    modifiedSubject = modifiedSubject.replace(/\s{2,}/g, " ").trim();
    changes.push(`reduced_emojis_${emojiCount}_to_1`);
  }

  const capsRatio = modifiedSubject.length > 5 ? (modifiedSubject.match(/[A-Z]/g) || []).length / modifiedSubject.length : 0;
  if (capsRatio > 0.5) {
    modifiedSubject = modifiedSubject.replace(/[A-Z]{4,}/g, (match) => {
      return match.charAt(0) + match.slice(1).toLowerCase();
    });
    changes.push("reduced_excessive_caps");
  }

  const excessiveExclamations = /!{2,}/g;
  if (excessiveExclamations.test(modifiedSubject)) {
    modifiedSubject = modifiedSubject.replace(excessiveExclamations, "!");
    changes.push("reduced_exclamations");
  }
  if (excessiveExclamations.test(modifiedHtml)) {
    modifiedHtml = modifiedHtml.replace(excessiveExclamations, "!");
  }

  const hiddenPixels = /<img\s[^>]*(width=['"]1['"]|height=['"]1['"]|display:\s*none)[^>]*>/gi;
  const pixelMatches = modifiedHtml.match(hiddenPixels) || [];
  if (pixelMatches.length > 1) {
    let pixelKept = 0;
    modifiedHtml = modifiedHtml.replace(hiddenPixels, (match) => {
      pixelKept++;
      return pixelKept <= 1 ? match : "";
    });
    changes.push(`removed_${pixelMatches.length - 1}_extra_tracking_pixels`);
  }

  const shortenerPatterns = /href=['"]https?:\/\/(bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|is\.gd|buff\.ly)\//gi;
  if (shortenerPatterns.test(modifiedHtml)) {
    changes.push("warning_url_shorteners_detected");
  }

  return {
    html: modifiedHtml,
    subject: modifiedSubject,
    modified: changes.length > 0,
    changes,
  };
}
