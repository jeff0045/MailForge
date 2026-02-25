import { storage } from "../storage";
import { MultiNodeProcessor } from "./multi-node-processor";
import { ispThrottleManager } from "./isp-throttle-manager";
import { telemetryCollector } from "./telemetry-collector";
import { traceCorridor } from "./trace-corridor";
import { bounceClassifier } from "./bounce-classifier";
import { createLogger } from "../utils/structured-logger";
import type { SendQueue } from "@shared/schema";

const log = createLogger("brain-worker");

const POLL_INTERVAL_MS = 1500;
const BATCH_SIZE = 200;
const MAX_CONCURRENT = 20;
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
}

export function startBrainQueueWorker(): void {
  traceCorridor.init();
  log.info("worker_started", { pollIntervalMs: POLL_INTERVAL_MS, batchSize: BATCH_SIZE, maxConcurrent: MAX_CONCURRENT });

  setInterval(async () => {
    if (isProcessing) return;
    try {
      isProcessing = true;
      await processBrainQueue();
    } catch (error) {
      log.error("poll_error", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      isProcessing = false;
    }
  }, POLL_INTERVAL_MS);

  setTimeout(async () => {
    if (!isProcessing) {
      isProcessing = true;
      try {
        await processBrainQueue();
      } catch (error) {
        log.error("initial_run_error", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        isProcessing = false;
      }
    }
  }, 6000);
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

async function isWarmupPhaseActive(): Promise<boolean> {
  try {
    const allNodes = await storage.getNodes();
    return allNodes.some(n => n.status === "active" && n.warmupEnabled && (n.warmupDay || 1) <= 14);
  } catch {
    return false;
  }
}

async function processBrainQueue(): Promise<void> {
  const items = await storage.getQueueBySource("brain_api", "queued", BATCH_SIZE, true);
  if (items.length === 0) return;

  const claimedIds = items.map(i => i.id);
  try {
    await Promise.all(claimedIds.map(id => storage.updateQueueItem(id, { status: "processing" })));
  } catch (claimErr) {
    log.warn("claim_error", { error: claimErr instanceof Error ? claimErr.message : String(claimErr) });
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

async function notifyBrainCallback(callbackUrl: string, event: Record<string, any>): Promise<void> {
  try {
    await fetch(callbackUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Source": "mailforge",
        "X-Event-Type": event.eventType || "unknown",
      },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5000),
    });
    log.info("brain_callback_sent", { callbackUrl, eventType: event.eventType });
  } catch (err) {
    log.warn("brain_callback_failed", { callbackUrl, error: err instanceof Error ? err.message : String(err) });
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

  if (payload.brandId && payload.contactId) {
    const brandUnsub = await storage.isContactUnsubscribedFromBrand(payload.contactId, payload.brandId);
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
    const verifiedDomainIds = allDomains
      .filter(d => d.dkimStatus === "verified" && d.spfStatus === "verified")
      .map(d => d.id);
    let domainIds = verifiedDomainIds.length > 0 ? verifiedDomainIds : (campaign.domainIds || []);

    if (domainIds.length === 0 && campaign.domainId) {
      domainIds = [campaign.domainId];
    }
    if (domainIds.length === 0) {
      domainIds = allDomains.map(d => d.id);
    }

    let nodeIds = campaignNodeIds;
    if (nodeIds.length === 0) {
      const allNodes = await storage.getNodes();
      nodeIds = allNodes.filter(n => n.status === "active").map(n => n.id);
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

      await storage.updateQueueItem(item.id, {
        status: "sent",
        sentAt: new Date(),
        nodeId: result.nodeId || null,
        providerMessageId: result.messageId || null,
        providerName,
        attempts: (item.attempts || 0) + 1,
      } as any);

      try {
        await storage.createEvent({
          eventType: "sent",
          contactId: item.contactId,
          campaignId: item.campaignId,
          sendQueueId: item.id,
          nodeId: result.nodeId || null,
          sendingDomainId: result.domainId || null,
          provider: providerName,
          timestamp: new Date(),
          meta: { source: "brain_api", correlationId: item.correlationId || undefined, recipientEmail: payload.recipientEmail },
        });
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
        itemLog.info("throttled_requeue", {
          recipient: payload.recipientEmail,
          error: errorMsg,
        });
        await storage.updateQueueItem(item.id, {
          status: "queued",
          error: `Throttled: ${errorMsg}`,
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

      const isHardBounce = /^5[0-9]{2}|permanent|invalid.*recipient|user.*unknown|mailbox.*not.*found|does.*not.*exist/i.test(errorMsg);

      if (isHardBounce) {
        try {
          await storage.createSuppression({
            email: payload.recipientEmail.toLowerCase(),
            reason: "bounce",
            source: "brain-worker-hard-bounce",
            isGlobal: true,
          });
        } catch (e) {}
        itemLog.warn("hard_bounce_suppressed", { recipient: payload.recipientEmail, error: errorMsg });

        await storage.updateQueueItem(item.id, {
          status: "failed",
          error: `Hard bounce: ${errorMsg}`,
          attempts: newAttempts,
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
        if (tracking.consecutiveSoftBounces >= 5 && !tracking.escalatedToGsl) {
          await storage.escalateBounceToGsl(payload.recipientEmail);
          itemLog.warn("soft_bounce_escalated", { recipient: payload.recipientEmail, bounces: tracking.consecutiveSoftBounces });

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
    await storage.updateQueueItem(item.id, {
      status: newAttempts >= 3 ? "failed" : "queued",
      error: errorMsg,
      attempts: newAttempts,
    });
    if (corrId) {
      traceCorridor.recordTransition(corrId, newAttempts >= 3 ? "failed" : "deferred", {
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
