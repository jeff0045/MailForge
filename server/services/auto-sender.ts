import { storage } from "../storage";
import { log } from "../index";
import { EmailSender } from "./email-sender";
import { isContactEligibleForCampaign } from "../utils/campaign-contact-eligibility";
import { MultiNodeProcessor } from "./multi-node-processor";
import { scheduleNextOccurrence } from "./campaign-scheduler";
import { db } from "../db";
import { sql } from "drizzle-orm";
import { recordHeartbeat, registerExpectedWorker } from "../utils/heartbeat";
import { alertSystem } from "./alert-system";

const SEND_LOOP_INTERVAL_MS = 5000;

/**
 * Audit Wave-7 F3 (2026-05-05): completion helper. Decides between two
 * terminal states for a campaign whose send queue just drained:
 *   • Recurring (repeatSchedule set, repeatLimit not exhausted) →
 *     `scheduleNextOccurrence` rolls scheduledAt forward and flips status
 *     back to "scheduled" for the NEXT occurrence.
 *   • One-shot (or recurring that just hit its limit) → status="sent".
 *
 * The previous implementation called `scheduleNextOccurrence` from the
 * campaign-scheduler claim path, which flipped status back to "scheduled"
 * before auto-sender's 5s tick could see it as "sending". Lazy queueing
 * never ran and the current occurrence was silently dropped. Moving the
 * rollover here guarantees the current occurrence finishes first.
 */
async function completeCampaignOrRollover(
  campaign: any,
  totalRecipients: number | undefined,
  reason: string,
): Promise<void> {
  // Re-fetch first so rollover decisions use the latest scheduledAt /
  // repeatLimit / repeatSchedule (e.g. an operator may have updated the
  // schedule mid-send).
  const fresh = (await storage.getCampaign(campaign.id)) ?? campaign;

  // Architect HIGH-2 follow-up (2026-05-05): if the campaign is no longer
  // in 'sending' status, another worker already finalized it — bail out
  // instead of overwriting their decision.
  if (fresh.status !== "sending") {
    log(`Campaign ${campaign.id}: completion skipped — status is '${fresh.status}' (another worker handled it)`, "auto-sender");
    return;
  }

  if (fresh.repeatSchedule && fresh.repeatSchedule !== "none") {
    try {
      // scheduleNextOccurrence now uses an atomic CAS (sending → scheduled)
      // so only ONE worker can win the rollover.
      const rolledOver = await scheduleNextOccurrence(fresh);
      if (rolledOver) {
        log(`Campaign ${campaign.id} status change: sending -> scheduled (recurring rollover; ${reason})`, "auto-sender");
        return;
      }
      // CAS lost OR repeatLimit exhausted. If status is no longer 'sending',
      // another worker won. Otherwise (limit exhausted), fall through to
      // the terminal CAS below.
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log(`scheduleNextOccurrence failed for campaign ${campaign.id}: ${errMsg}`, "auto-sender");
      // Audit W6: a swallowed rollover failure silently skips a recurrence — the
      // campaign falls through to the terminal 'sent' CAS below and no future
      // occurrence is scheduled. Alert so an operator can re-schedule it. Best
      // effort: alerting must never block the terminal CAS that frees the campaign.
      try {
        await alertSystem.alertCampaignRolloverFailed(fresh.id, fresh.name ?? `#${fresh.id}`, errMsg);
      } catch (alertErr) {
        log(`Failed to raise rollover-failed alert for campaign ${campaign.id}: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`, "auto-sender");
      }
      // Continue to terminal CAS — better to mark sent than leave stuck.
    }
  }

  // Terminal: CAS sending → sent so concurrent workers cannot stomp.
  const claimed = await storage.tryTransitionCampaignStatus(campaign.id, "sending", "sent");
  if (!claimed) {
    log(`Campaign ${campaign.id}: terminal CAS lost (status no longer 'sending') — another worker handled it`, "auto-sender");
    return;
  }
  // Apply the side fields (sentAt + totalRecipients) in a follow-up write.
  // The CAS above already locked the terminal state, so this UPDATE cannot race.
  await storage.updateCampaign(campaign.id, {
    sentAt: new Date(),
    ...(totalRecipients !== undefined ? { totalRecipients } : {}),
  });
  log(`Campaign ${campaign.id} status change: sending -> sent (${reason})`, "auto-sender");
}

let isProcessing = false;
let stopRequested = false;
// B-AUDIT-2026-05-22 (round 3): Set instead of array — see trackTimeout /
// trackInterval. One-shot timers self-evict after firing.
const allTimers = new Set<NodeJS.Timeout>();
const emailSender = new EmailSender();
const multiNodeProcessor = new MultiNodeProcessor();

/**
 * T-9.5 #3: graceful drain. After this is called, the loop refuses to
 * claim new work. In-flight work continues until processBatch returns.
 * The unified SIGTERM handler in server/index.ts waits up to 25s for
 * in-flight to drain before forcing exit.
 *
 * All timers (intervals + initial setTimeout) are tracked in allTimers so
 * shutdown can fully cancel scheduled work — see code review T-9.5 finding.
 */
export function stopAutoSender(): void {
  stopRequested = true;
  for (const t of allTimers) {
    clearInterval(t);
    clearTimeout(t);
  }
  allTimers.clear();
}

/**
 * B-AUDIT-2026-05-22 (round 3): self-evicting timer helper.
 * Pre-fix `allTimers` was a plain array — one-shot setTimeouts never
 * removed themselves after firing, so the array grew unbounded for the
 * process lifetime (one entry per scheduled retry / initial-boot timer).
 * Set + auto-delete keeps `allTimers.size` accurate to LIVE timers only,
 * which matters for the shutdown drain path (we don't waste cycles
 * clearing already-fired timer handles, and memory stays flat).
 */
function trackInterval(handle: NodeJS.Timeout): NodeJS.Timeout {
  allTimers.add(handle);
  return handle;
}
function trackTimeout(fn: () => void | Promise<void>, ms: number): NodeJS.Timeout {
  let handle: NodeJS.Timeout;
  handle = setTimeout(async () => {
    try {
      await fn();
    } finally {
      allTimers.delete(handle);
    }
  }, ms);
  allTimers.add(handle);
  return handle;
}

export function isAutoSenderProcessing(): boolean {
  return isProcessing;
}

export function isAutoSenderStopRequested(): boolean {
  return stopRequested;
}

const campaignHourlySends = new Map<number, { count: number; windowStart: number }>();

/**
 * B-AUDIT-2026-05-22 (round 3): unbounded-Map leak fix.
 * Pre-fix `campaignHourlySends` only RESET entries to zero when the 1h
 * window expired — entries for dead/completed campaigns lived forever.
 * Over months of operation with rolling one-off campaigns, the Map grew
 * without bound (heap leak + slower `getCampaignThrottleStatus` scan).
 * Called once per send-loop tick (cheap — O(N) over only stale entries).
 */
function evictStaleCampaignHourlySends(): void {
  const now = Date.now();
  // 2× window = 2h. Anything older than that is unambiguously dead and
  // the count===0 reset path will never fire because nobody's calling
  // addCampaignHourlySends for it.
  const STALE_THRESHOLD_MS = 2 * 3600_000;
  for (const [id, entry] of campaignHourlySends) {
    if (now - entry.windowStart > STALE_THRESHOLD_MS) {
      campaignHourlySends.delete(id);
    }
  }
}

function getCampaignHourlySends(campaignId: number): number {
  const entry = campaignHourlySends.get(campaignId);
  if (!entry) return 0;
  const now = Date.now();
  if (now - entry.windowStart > 3600_000) {
    campaignHourlySends.set(campaignId, { count: 0, windowStart: now });
    return 0;
  }
  return entry.count;
}

function addCampaignHourlySends(campaignId: number, count: number): void {
  const entry = campaignHourlySends.get(campaignId);
  const now = Date.now();
  if (!entry || now - entry.windowStart > 3600_000) {
    campaignHourlySends.set(campaignId, { count, windowStart: now });
  } else {
    entry.count += count;
  }
}

async function getCampaignSentToday(campaignId: number): Promise<number> {
  try {
    const result = await db.execute(sql`
      SELECT COUNT(*)::int as cnt FROM send_queue
      WHERE campaign_id = ${campaignId}
        AND status IN ('sent','delivered')
        AND sent_at >= CURRENT_DATE
    `);
    return Number(result.rows[0]?.cnt || 0);
  } catch {
    return 0;
  }
}

interface PriorityConfig {
  tier: "high" | "normal" | "low";
  batchSize: number;
  hourlyCap: number;
  skipWhenHighActive: boolean;
}

function getPriorityConfig(priority: number): PriorityConfig {
  if (priority >= 10) {
    return { tier: "high", batchSize: 500, hourlyCap: Infinity, skipWhenHighActive: false };
  }
  if (priority <= -10) {
    return { tier: "low", batchSize: 50, hourlyCap: 2000, skipWhenHighActive: true };
  }
  return { tier: "normal", batchSize: 200, hourlyCap: Infinity, skipWhenHighActive: false };
}

export function getCampaignThrottleStatus(): Array<{
  campaignId: number;
  sentThisHour: number;
  windowStart: number;
}> {
  const result: Array<{ campaignId: number; sentThisHour: number; windowStart: number }> = [];
  const now = Date.now();
  for (const [id, entry] of campaignHourlySends) {
    if (now - entry.windowStart <= 3600_000) {
      result.push({ campaignId: id, sentThisHour: entry.count, windowStart: entry.windowStart });
    }
  }
  return result;
}

export async function startAutoSender(): Promise<void> {
  log("Auto-sender started - priority-aware throttling enabled (high/normal/low) with daily caps", "auto-sender");
  stopRequested = false;
  // T-9.7 round 2: register so /api/health treats a never-started auto_sender
  // as stale (instead of silently absent). Architect flagged this gap.
  registerExpectedWorker("auto_sender");
  
  trackInterval(setInterval(async () => {
    if (isProcessing || stopRequested) {
      return;
    }
    
    try {
      isProcessing = true;
      await processAllSendingCampaigns();
      // B-AUDIT-2026-05-22 (round 3): sweep dead-campaign entries from the
      // hourly-send map every tick. O(N) over only stale entries, cheap.
      evictStaleCampaignHourlySends();
      // T-9.7 #8: heartbeat ONLY on successful tick — a tick that throws
      // doesn't refresh, so /api/health detects a perpetually-erroring loop.
      recordHeartbeat("auto_sender");
    } catch (error) {
      log(`Auto-sender error: ${error}`, "auto-sender");
    } finally {
      isProcessing = false;
    }
  }, SEND_LOOP_INTERVAL_MS));
  
  trackTimeout(async () => {
    if (!isProcessing && !stopRequested) {
      isProcessing = true;
      try {
        await processAllSendingCampaigns();
      } catch (error) {
        log(`Auto-sender initial run error: ${error}`, "auto-sender");
      } finally {
        isProcessing = false;
      }
    }
  }, 5000);
}

async function processAllSendingCampaigns(): Promise<void> {
  const campaigns = await storage.getCampaigns();
  const sendingCampaigns = campaigns.filter(c => c.status === "sending");
  
  if (sendingCampaigns.length === 0) {
    return;
  }
  
  sendingCampaigns.sort((a, b) => ((b as any).priority || 0) - ((a as any).priority || 0));
  
  const hasHighPriority = sendingCampaigns.some(c => (c.priority || 0) >= 10);
  
  log(`Found ${sendingCampaigns.length} campaign(s) with 'sending' status${hasHighPriority ? ' (HIGH priority active — low priority throttled)' : ''}`, "auto-sender");
  
  for (const campaign of sendingCampaigns) {
    const priority = campaign.priority || 0;
    const config = getPriorityConfig(priority);
    
    if (config.skipWhenHighActive && hasHighPriority) {
      log(`Campaign ${campaign.id}: SKIPPED this cycle (low priority, high priority campaigns active)`, "auto-sender");
      continue;
    }
    
    if (config.hourlyCap !== Infinity) {
      const sentThisHour = getCampaignHourlySends(campaign.id);
      if (sentThisHour >= config.hourlyCap) {
        log(`Campaign ${campaign.id}: THROTTLED (${config.tier} priority, ${sentThisHour}/${config.hourlyCap} hourly cap reached)`, "auto-sender");
        continue;
      }
    }
    
    const dailyLimit = (campaign as any).dailySendLimit as number | null;
    if (dailyLimit && dailyLimit > 0) {
      const sentToday = await getCampaignSentToday(campaign.id);
      if (sentToday >= dailyLimit) {
        log(`Campaign ${campaign.id}: DAILY CAP reached (${sentToday.toLocaleString()}/${dailyLimit.toLocaleString()}/day) — resumes tomorrow`, "auto-sender");
        continue;
      }
    }
    
    try {
      await processCampaign(campaign, config);
    } catch (error) {
      log(`Failed to process campaign ${campaign.id}: ${error}`, "auto-sender");
    }
  }
}

async function processCampaign(campaign: any, priorityConfig: PriorityConfig): Promise<void> {
  const totalQueueCount = await storage.getQueueCountByCampaign(campaign.id);

  // S7 (2026-05-07): only ever GROW totalRecipients, never shrink it.
  // The prior code (`totalQueueCount !== (campaign.totalRecipients || 0)`)
  // would rewrite totalRecipients DOWN to the live queue depth, then
  // completeCampaignOrRollover would observe `sent_count >> total_recipients`
  // and immediately flip status back to 'sent'. This is exactly the
  // resume-bug documented in the gotchas (campaign 51: 48,319 sent vs
  // total_recipients=735 because the audience got shrunk). We also
  // skip Brain-pushed rows entirely — those are per-day pushes whose
  // depth has no relationship to the campaign's intended audience size.
  if (
    !campaign.isTimezoneAware &&
    totalQueueCount > (campaign.totalRecipients || 0)
  ) {
    await storage.updateCampaign(campaign.id, { totalRecipients: totalQueueCount });
    log(`Grew totalRecipients for campaign ${campaign.id}: ${campaign.totalRecipients || 0} → ${totalQueueCount}`, "auto-sender");
    campaign.totalRecipients = totalQueueCount;
  }
  
  if (totalQueueCount === 0) {
    if (campaign.isTimezoneAware) {
      log(`Campaign ${campaign.id}: timezone-aware campaign with empty queue - waiting for scheduler to queue cohorts`, "auto-sender");
      return;
    }
    
    log(`Queueing contacts for campaign ${campaign.id}: ${campaign.name}`, "auto-sender");
    
    let contacts: any[] = [];
    
    if ((campaign as any).segmentIds && (campaign as any).segmentIds.length > 0) {
      const segmentIds = (campaign as any).segmentIds as number[];
      const seenEmails = new Set<string>();
      for (const segmentId of segmentIds) {
        const segmentContacts = await storage.getSegmentContacts(segmentId);
        for (const contact of segmentContacts) {
          if (!seenEmails.has(contact.email.toLowerCase())) {
            seenEmails.add(contact.email.toLowerCase());
            contacts.push(contact);
          }
        }
      }
      log(`Multi-segment resolved to ${contacts.length} unique contacts for campaign ${campaign.id}`, "auto-sender");
    } else if (campaign.segmentId) {
      const segmentContacts = await storage.getSegmentContacts(campaign.segmentId);
      contacts = segmentContacts;
      log(`Segment ${campaign.segmentId} resolved to ${contacts.length} contacts for campaign ${campaign.id}`, "auto-sender");
    } else if (campaign.listIds && campaign.listIds.length > 0) {
      const seenEmails = new Set<string>();
      for (const listId of campaign.listIds) {
        const listContacts = await storage.getContactsByListId(listId);
        for (const contact of listContacts) {
          if (!seenEmails.has(contact.email.toLowerCase())) {
            seenEmails.add(contact.email.toLowerCase());
            contacts.push(contact);
          }
        }
      }
      log(`Multi-list resolved to ${contacts.length} unique contacts for campaign ${campaign.id}`, "auto-sender");
    } else if (campaign.listId) {
      contacts = await storage.getContactsByListId(campaign.listId);
    }
    
    const eligibleContacts = contacts.filter((contact: any) =>
      isContactEligibleForCampaign(contact, campaign),
    );

    // Audit W2: batch the suppression + already-queued-today lookups into ONE
    // query each, up front, instead of two DB round-trips per contact. On a
    // 100k+ contact campaign the old per-contact N+1 issued 200k queries and
    // dominated queueing latency. The set membership checks below are O(1) and
    // preserve the exact same skip semantics.
    const suppressedEmails = await storage.getSuppressedEmails(eligibleContacts.map((c: any) => c.email));
    const alreadyQueuedIds = await storage.getContactIdsQueuedToday(campaign.id);

    let queuedCount = 0;
    let skippedDupes = 0;
    for (const contact of eligibleContacts) {
      if (suppressedEmails.has((contact.email || "").toLowerCase())) continue;

      if (alreadyQueuedIds.has(contact.id)) {
        skippedDupes++;
        continue;
      }
      
      await storage.createQueueItem({
        campaignId: campaign.id,
        contactId: contact.id,
        status: "pending",
      });
      queuedCount++;
    }
    if (skippedDupes > 0) {
      log(`Campaign ${campaign.id}: skipped ${skippedDupes} already-queued contacts (dedup)`, "auto-sender");
    }
    
    if (queuedCount > 0) {
      await storage.updateCampaign(campaign.id, { 
        totalRecipients: queuedCount,
      });
      log(`Queued ${queuedCount} contacts for campaign ${campaign.id}`, "auto-sender");
    } else {
      await completeCampaignOrRollover(campaign, undefined, "no contacts to send");
      return;
    }
  }
  
  const pendingItems = await storage.getQueueByCampaign(campaign.id, "pending", 10000);
  const queuedItems = await storage.getQueueByCampaign(campaign.id, "queued", 10000);
  const deferredItems = await storage.getQueueByCampaign(campaign.id, "deferred", 100000);
  
  const now = new Date();
  let requeued = 0;
  for (const item of deferredItems) {
    const retryTime = item.scheduledSendTime ? new Date(item.scheduledSendTime) : null;
    if (!retryTime || retryTime <= now) {
      await storage.updateQueueItem(item.id, { status: "queued", scheduledSendTime: null, error: null });
      requeued++;
    }
  }
  if (requeued > 0) {
    log(`Campaign ${campaign.id}: re-queued ${requeued} deferred items for retry`, "auto-sender");
  }
  
  const itemsToProcess = [...pendingItems, ...queuedItems];
  const totalProcessable = itemsToProcess.length + requeued;
  
  if (totalProcessable === 0) {
    const remainingDeferred = deferredItems.length - requeued;
    
    if (remainingDeferred > 0) {
      log(`Campaign ${campaign.id}: ${remainingDeferred} items still deferred (retry time not reached yet)`, "auto-sender");
      return;
    }
    
    const expectedRecipients = campaign.totalRecipients || 0;
    if (campaign.isTimezoneAware && expectedRecipients > 0 && totalQueueCount < expectedRecipients * 0.9) {
      log(`Campaign ${campaign.id}: timezone-aware, ${totalQueueCount}/${expectedRecipients} contacts queued - waiting for remaining cohorts`, "auto-sender");
      return;
    }
    
    await completeCampaignOrRollover(campaign, totalQueueCount, `completed ${totalQueueCount}/${expectedRecipients}`);
    return;
  }
  
  let effectiveBatch = priorityConfig.batchSize;
  
  if (priorityConfig.hourlyCap !== Infinity) {
    const sentThisHour = getCampaignHourlySends(campaign.id);
    const remaining = priorityConfig.hourlyCap - sentThisHour;
    effectiveBatch = Math.min(effectiveBatch, Math.max(remaining, 0));
  }
  
  const dailyLimit = (campaign as any).dailySendLimit as number | null;
  if (dailyLimit && dailyLimit > 0) {
    const sentToday = await getCampaignSentToday(campaign.id);
    const dailyRemaining = dailyLimit - sentToday;
    effectiveBatch = Math.min(effectiveBatch, Math.max(dailyRemaining, 0));
  }
  
  if (effectiveBatch <= 0) {
    log(`Campaign ${campaign.id}: batch capped to 0 — hourly or daily limit reached`, "auto-sender");
    return;
  }
  
  const tierLabel = priorityConfig.tier.toUpperCase();
  const capInfo = priorityConfig.hourlyCap !== Infinity 
    ? ` [${getCampaignHourlySends(campaign.id)}/${priorityConfig.hourlyCap}/hr]` 
    : '';
  const dailyInfo = dailyLimit ? ` [daily cap: ${dailyLimit.toLocaleString()}/day]` : '';
  log(`[${tierLabel}] Processing campaign ${campaign.id} (batch: ${effectiveBatch}${capInfo}${dailyInfo})`, "auto-sender");
  
  const result = await multiNodeProcessor.processCampaignQueue(campaign, effectiveBatch);
  
  addCampaignHourlySends(campaign.id, result.successful);
  
  log(`Campaign ${campaign.id}: sent ${result.successful}, failed ${result.failed}`, "auto-sender");
  
  const sentCount = await storage.getQueueCountByCampaign(campaign.id, "sent");
  
  await storage.updateCampaign(campaign.id, {
    sentCount: sentCount,
  });
  
  const remainingPending = await storage.getQueueCountByCampaign(campaign.id, "pending");
  const remainingQueued = await storage.getQueueCountByCampaign(campaign.id, "queued");
  const remainingDeferred = await storage.getQueueCountByCampaign(campaign.id, "deferred");
  const totalRemaining = remainingPending + remainingQueued + remainingDeferred;
  
  if (totalRemaining === 0) {
    const totalInQueue = await storage.getQueueCountByCampaign(campaign.id);
    const expectedRecipients = campaign.totalRecipients || 0;
    
    if (campaign.isTimezoneAware && expectedRecipients > 0 && totalInQueue < expectedRecipients * 0.9) {
      log(`Campaign ${campaign.id}: timezone-aware batch done, ${totalInQueue}/${expectedRecipients} contacts queued so far - waiting for remaining cohorts`, "auto-sender");
      return;
    }
    
    await completeCampaignOrRollover(campaign, totalInQueue, `completed ${totalInQueue}/${expectedRecipients}`);
  } else {
    if (remainingDeferred > 0) {
      log(`Campaign ${campaign.id}: ${remainingPending + remainingQueued} pending/queued, ${remainingDeferred} deferred (waiting for node capacity)`, "auto-sender");
    } else {
      log(`Campaign ${campaign.id}: ${totalRemaining} emails still pending/queued`, "auto-sender");
    }
  }
}
