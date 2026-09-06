import { storage } from "../storage";
import type { Campaign, Contact } from "@shared/schema";
import { isContactEligibleForCampaign } from "../utils/campaign-contact-eligibility";
import { campaigns, auditLog } from "@shared/schema";
import { db } from "../db";
import { and, eq } from "drizzle-orm";
import { dynamicSegmentResolver } from "./dynamic-segment-resolver";
import {
  isPredictiveSendTimeEnabled,
  getPredictiveWindowHours,
  getPredictedLocalHoursForContacts,
  type HourPrediction,
} from "../utils/predictive-send-time";

const SCHEDULER_INTERVAL_MS = 300000;
const TICK_WATCHDOG_MS = SCHEDULER_INTERVAL_MS * 4; // abandon if a tick hangs >20min
let schedulerInterval: NodeJS.Timeout | null = null;
let tickInProgress = false;
let tickStartedAt = 0;
let skippedTickCount = 0;
// Token-based tick ownership: only the tick that owns the *current* token may
// clear tickInProgress in its finally block. The watchdog increments the token
// when it abandons a hung tick, neutering the abandoned tick's finally so that
// when (if ever) it completes, it cannot clear the flag and cause overlap.
let currentTickToken = 0;

const validTimezoneCache = new Map<string, boolean>();

function isValidTimezone(tz: string): boolean {
  if (!tz) return false;
  const cached = validTimezoneCache.get(tz);
  if (cached !== undefined) return cached;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    validTimezoneCache.set(tz, true);
    return true;
  } catch {
    validTimezoneCache.set(tz, false);
    return false;
  }
}

function getLocalTimeInTz(timezone: string, date: Date = new Date()): { hour: number; minute: number; dateStr: string; dayOfWeek: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "numeric", minute: "numeric",
    year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find(p => p.type === type)?.value || "0";
  const hour = parseInt(get("hour"), 10);
  const minute = parseInt(get("minute"), 10);
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const dateStr = `${year}-${month}-${day}`;
  const weekdayStr = get("weekday");
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayOfWeek = dayMap[weekdayStr] ?? new Date(dateStr).getDay();
  return { hour: hour === 24 ? 0 : hour, minute, dateStr, dayOfWeek };
}

function compareDateStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export async function startCampaignScheduler(): Promise<void> {
  if (schedulerInterval) {
    return;
  }

  console.log("[scheduler] Starting campaign scheduler (hourly cohort-based with IANA timezones)");

  schedulerInterval = setInterval(async () => {
    if (tickInProgress) {
      const hangMs = Date.now() - tickStartedAt;
      if (hangMs > TICK_WATCHDOG_MS) {
        // Abandon hung tick: bump the token so its (eventual) finally is a no-op.
        // We deliberately set tickInProgress=false here to allow a new tick to
        // start; the abandoned tick can no longer race-clear the flag because
        // currentTickToken !== its captured token.
        const abandonedToken = currentTickToken;
        currentTickToken++;
        tickInProgress = false;
        skippedTickCount = 0;
        console.error(`[scheduler] WATCHDOG: tick #${abandonedToken} hung ${hangMs}ms (>${TICK_WATCHDOG_MS}ms), abandoning and starting fresh tick #${currentTickToken + 1}`);
      } else {
        skippedTickCount++;
        console.warn(`[scheduler] Previous tick #${currentTickToken} still running (${hangMs}ms), skipping (consecutive skips=${skippedTickCount})`);
        return;
      }
    }
    const myToken = ++currentTickToken;
    tickInProgress = true;
    tickStartedAt = Date.now();
    try {
      await checkScheduledCampaigns();
      await processTimezoneAwareCampaigns();
      skippedTickCount = 0;
    } catch (error) {
      console.error(`[scheduler] Error in tick #${myToken}:`, error);
    } finally {
      // Only the currently-active tick may clear the flag. If watchdog has
      // abandoned us (currentTickToken advanced past myToken), do nothing.
      if (currentTickToken === myToken) {
        tickInProgress = false;
        const tickMs = Date.now() - tickStartedAt;
        if (tickMs > SCHEDULER_INTERVAL_MS * 0.8) {
          console.warn(`[scheduler] Tick #${myToken} took ${tickMs}ms (>80% of interval) — risk of skipped ticks`);
        }
      } else {
        const tickMs = Date.now() - tickStartedAt;
        console.warn(`[scheduler] Abandoned tick #${myToken} finally completed after ${tickMs}ms; not clearing flag (current=${currentTickToken})`);
      }
    }
  }, SCHEDULER_INTERVAL_MS);

  // Initial run on startup
  const startupToken = ++currentTickToken;
  tickInProgress = true;
  tickStartedAt = Date.now();
  try {
    await checkScheduledCampaigns();
    await processTimezoneAwareCampaigns();
  } catch (startupErr) {
    console.warn("[scheduler] Initial campaign check failed (will retry on next interval):", startupErr instanceof Error ? startupErr.message : String(startupErr));
  } finally {
    if (currentTickToken === startupToken) {
      tickInProgress = false;
    }
  }
}

export function stopCampaignScheduler(): void {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    console.log("[scheduler] Campaign scheduler stopped");
  }
}

async function checkScheduledCampaigns(): Promise<void> {
  const campaigns = await storage.getCampaigns();
  const now = new Date();
  const currentDayOfWeek = getDayAbbrev(now.getUTCDay());

  for (const campaign of campaigns) {
    if (campaign.status !== "scheduled" || !campaign.scheduledAt) {
      continue;
    }

    if (campaign.isTimezoneAware && campaign.sendTimeLocal) {
      continue;
    }

    const scheduledTime = new Date(campaign.scheduledAt);
    
    if (now >= scheduledTime) {
      const shouldSend = await shouldSendCampaign(campaign, currentDayOfWeek);
      
      if (shouldSend) {
        // Atomic claim: xact-scoped advisory lock + conditional UPDATE in one transaction.
        // Pool-safe (lock auto-released at COMMIT), and the conditional UPDATE alone
        // already serializes via row-lock, so this is belt-and-suspenders for multi-instance.
        const claimed = await storage.tryClaimCampaignForSending(campaign.id, "scheduled");
        if (!claimed) {
          console.log(`[scheduler] Campaign "${campaign.name}" (ID: ${campaign.id}) not claimed (lost race or already transitioned), skipping`);
          continue;
        }
        console.log(`[scheduler] Triggering campaign "${campaign.name}" (ID: ${campaign.id}) — claim won`);

        // Audit Wave-7 F3 (2026-05-05): rolling over to the NEXT occurrence
        // here (right after the claim) used to flip status back to 'scheduled'
        // before auto-sender's 5s tick saw the campaign in 'sending' status,
        // so its lazy queueing path (which gates on status==='sending') never
        // ran and the current occurrence was silently skipped. Rollover is
        // now triggered from auto-sender's completion paths instead — once
        // the current send genuinely finishes.
      }
    }
  }
}

async function processTimezoneAwareCampaigns(): Promise<void> {
  const campaigns = await storage.getCampaigns();
  const nowDate = new Date();

  const tzCampaigns = campaigns.filter(c => 
    (c.status === 'scheduled' || c.status === 'sending') && c.isTimezoneAware && c.sendTimeLocal
  );
  console.log(`[scheduler] Processing ${tzCampaigns.length} timezone-aware campaigns (scheduled + sending)`);

  for (const campaign of tzCampaigns) {
    console.log(`[scheduler] Processing timezone-aware campaign "${campaign.name}" (ID: ${campaign.id}, status: ${campaign.status})`);

    const scheduledDate = campaign.scheduledAt ? new Date(campaign.scheduledAt) : null;
    if (!scheduledDate) {
      console.log(`[scheduler] Campaign ${campaign.id} has no scheduledAt date, skipping`);
      continue;
    }

    const isOneTime = !campaign.repeatSchedule || campaign.repeatSchedule === "none";
    const targetDateStr = scheduledDate.toISOString().split("T")[0];
    console.log(`[scheduler] Campaign ${campaign.id}: targetDate=${targetDateStr}, sendTimeLocal=${campaign.sendTimeLocal}, handleMissed=${campaign.handleMissedWindow}`);
    
    const [targetHour, targetMinute] = campaign.sendTimeLocal!.split(":").map(Number);
    if (isNaN(targetHour)) continue;
    const targetMinuteVal = targetMinute || 0;

    const contacts = await getContactsForCampaign(campaign);
    const defaultTz = campaign.defaultTimezone || "UTC";
    
    if (campaign.status === "scheduled" && contacts.length > 0) {
      const transitioned = await storage.tryTransitionCampaignStatus(campaign.id, "scheduled", "sending");
      if (!transitioned) {
        console.log(`[scheduler] TZ campaign "${campaign.name}" (ID: ${campaign.id}) already transitioned, skipping`);
        continue;
      }
      await storage.updateCampaign(campaign.id, { totalRecipients: contacts.length });
      console.log(`[scheduler] Campaign "${campaign.name}" status → sending (atomic), totalRecipients set to ${contacts.length} from list`);
    } else if (campaign.status === "sending" && contacts.length > 0 && (campaign.totalRecipients || 0) < contacts.length * 0.5) {
      await storage.updateCampaign(campaign.id, { totalRecipients: contacts.length });
      console.log(`[scheduler] Campaign "${campaign.name}" totalRecipients corrected: ${campaign.totalRecipients || 0} → ${contacts.length} (from list)`);
    }
    
    const tzGroups = new Map<string, Contact[]>();
    for (const contact of contacts) {
      const tz = getValidTimezone(contact.timezone, defaultTz);
      if (!tzGroups.has(tz)) tzGroups.set(tz, []);
      tzGroups.get(tz)!.push(contact);
    }

    for (const [timezone, tzContacts] of Array.from(tzGroups)) {
      try {
        const localNow = getLocalTimeInTz(timezone, nowDate);
        const localHour = localNow.hour;
        const localMinute = localNow.minute;
        const localDate = localNow.dateStr;
        const localDayOfWeek = getDayAbbrev(localNow.dayOfWeek);
        
        const handleMissed = campaign.handleMissedWindow || "wait_next_day";
        
        let shouldProcessCohort = false;
        
        if (localHour === targetHour) {
          shouldProcessCohort = true;
          if (handleMissed === "wait_next_day" && localMinute > 30) {
            shouldProcessCohort = false;
          }
        } else if (handleMissed === "wait_next_day" && isOneTime && campaign.status === "sending") {
          const cmp = compareDateStrings(localDate, targetDateStr);
          if (cmp > 0) {
            shouldProcessCohort = true;
            console.log(`[scheduler] Rescue send: one-time campaign "${campaign.name}" missed window in ${timezone} (date ${localDate} > ${targetDateStr}) - sending now`);
          } else if (cmp === 0 && (localHour > targetHour + 2)) {
            shouldProcessCohort = true;
            console.log(`[scheduler] Rescue send: one-time campaign "${campaign.name}" missed ${targetHour}:00 by 2+ hours in ${timezone} (now ${localHour}:${String(localMinute).padStart(2, '0')}) - sending now`);
          }
        } else if (handleMissed === "send_now") {
          const dateComparison = compareDateStrings(localDate, targetDateStr);
          
          if (isOneTime) {
            if (localHour > targetHour || (localHour === targetHour && localMinute > 30)) {
              shouldProcessCohort = true;
              console.log(`[scheduler] Auto-send: ${timezone} local time ${localHour}:${localMinute} > target ${targetHour}:00 - sending NOW`);
            } else if (dateComparison > 0) {
              shouldProcessCohort = true;
              console.log(`[scheduler] Catch-up: ${timezone} date ${localDate} > target ${targetDateStr} - sending now`);
            }
          } else {
            if (localHour > targetHour) {
              const shouldRun = await shouldSendCampaign(campaign, localDayOfWeek);
              if (shouldRun) {
                shouldProcessCohort = true;
                console.log(`[scheduler] Catch-up (recurring): ${timezone} is at hour ${localHour}, target was ${targetHour} - sending now`);
              }
            }
          }
        }

        // Predictive per-user send time (env-gated, default OFF). When enabled,
        // additionally process the cohort during the hours surrounding the
        // campaign's target hour, so each contact can be queued at THEIR learned
        // best local hour (gated per-contact below). The flag-off path above is
        // untouched. The per-campaign already-queued-today set still guarantees
        // one send per day.
        const predictiveOn = isPredictiveSendTimeEnabled();
        const predWindow = getPredictiveWindowHours();
        // True only when THIS hour is being processed solely because predictive
        // widened the window (i.e. the legacy logic would NOT have run now). If
        // the prediction lookup later fails, we must NOT process such an hour —
        // otherwise we'd queue the whole cohort at the wrong hour.
        let admittedByPredictiveWindow = false;
        if (predictiveOn && !shouldProcessCohort && predWindow > 0) {
          const withinWindow =
            localHour >= targetHour - predWindow && localHour <= targetHour + predWindow;
          if (withinWindow) {
            if (isOneTime) {
              if (compareDateStrings(localDate, targetDateStr) === 0) {
                shouldProcessCohort = true;
                admittedByPredictiveWindow = true;
              }
            } else if (compareDateStrings(localDate, targetDateStr) >= 0) {
              const shouldRun = await shouldSendCampaign(campaign, localDayOfWeek);
              if (shouldRun) {
                shouldProcessCohort = true;
                admittedByPredictiveWindow = true;
              }
            }
          }
        }

        if (!shouldProcessCohort) continue;
        
        if (isOneTime && localHour === targetHour && handleMissed !== "send_now") {
          if (localDate !== targetDateStr) continue;
        } else if (!isOneTime && localHour === targetHour) {
          if (compareDateStrings(localDate, targetDateStr) < 0) continue;
          
          const shouldRun = await shouldSendCampaign(campaign, localDayOfWeek);
          if (!shouldRun) continue;
        }

        // Resolve each contact's learned best local hour once per cohort. With
        // the flag OFF this stays null and the per-contact gate below is skipped,
        // so behavior is identical to before.
        let predictions: Map<number, HourPrediction> | null = null;
        if (predictiveOn) {
          try {
            predictions = await getPredictedLocalHoursForContacts(
              tzContacts.map((c) => c.id),
              timezone,
              targetHour,
            );
          } catch (error) {
            console.error(`[scheduler] predictive send-time lookup failed for ${timezone}, falling back to target hour:`, error);
            predictions = null;
          }
        }

        // Safe fallback: if the prediction lookup failed AND this hour is only
        // being processed because predictive widened the window, skip the cohort
        // this tick (a later tick retries). Never process an expanded-window hour
        // without predictions — that would queue the whole cohort at the wrong
        // hour. Cohorts admitted by the legacy on-time/missed/catch-up logic fall
        // through and queue normally (predictive gate below is a no-op when null).
        if (predictiveOn && predictions === null && admittedByPredictiveWindow) {
          continue;
        }
        
        let queuedCount = 0;
        const batchSize = 2000;

        // Audit W2: load the already-queued-today contact IDs for this campaign in
        // ONE query, instead of a per-contact dedup round-trip (the old
        // N+1 that issued one query per cohort member). Bounded by cohort
        // count (~one per timezone), and the membership check below is O(1) with
        // identical dedup semantics.
        const alreadyQueuedIds = await storage.getContactIdsQueuedToday(campaign.id);

        for (let i = 0; i < tzContacts.length; i += batchSize) {
          const batch = tzContacts.slice(i, i + batchSize);
          
          for (const contact of batch) {
            try {
              // Predictive gate: queue a contact at the FIRST processed hour at or
              // after their learned preferred local hour. Using ">= desired"
              // (rather than "== desired") guarantees no contact is dropped even
              // if a tick is missed — a passed-preferred-hour contact still gets
              // queued at the next processed hour, and at the latest by targetHour
              // (the always-processed on-time branch). Contacts without signal, or
              // whose preferred hour falls outside the window, clamp to targetHour.
              if (predictiveOn && predictions) {
                const pred = predictions.get(contact.id);
                let desiredHour = pred && pred.hasData ? pred.hour : targetHour;
                if (desiredHour < targetHour - predWindow || desiredHour > targetHour + predWindow) {
                  desiredHour = targetHour;
                }
                if (localHour < desiredHour) continue;
              }

              if (alreadyQueuedIds.has(contact.id)) continue;

              await storage.createQueueItem({
                campaignId: campaign.id,
                contactId: contact.id,
                status: "queued",
                scheduledSendTime: nowDate,
              });
              // Track within this tick so the same contact can't be re-queued by a
              // later batch/cohort before the next getContactIdsQueuedToday refresh.
              alreadyQueuedIds.add(contact.id);
              queuedCount++;
            } catch (error) {
              console.error(`[scheduler] Failed to queue contact ${contact.id}:`, error);
            }
          }
        }
        
        if (queuedCount > 0) {
          console.log(`[scheduler] Timezone cohort ${timezone}: queued ${queuedCount} contacts at ${campaign.sendTimeLocal} for campaign "${campaign.name}"`);
          
          const totalInQueue = await storage.getQueueCountByCampaign(campaign.id);
          console.log(`[scheduler] Campaign "${campaign.name}" queued so far: ${totalInQueue}/${campaign.totalRecipients || '?'} contacts`);
        }
      } catch (error) {
        console.error(`[scheduler] Error processing timezone ${timezone}:`, error);
      }
    }
  }
}

function getValidTimezone(contactTz: string | null, fallback: string): string {
  if (contactTz && isValidTimezone(contactTz)) {
    return contactTz;
  }
  return isValidTimezone(fallback) ? fallback : "UTC";
}

async function getContactsForCampaign(campaign: Campaign): Promise<Contact[]> {
  let contacts: Contact[];
  
  // Multi-segment targeting
  if ((campaign as any).segmentIds && (campaign as any).segmentIds.length > 0) {
    const segmentIds = (campaign as any).segmentIds as number[];
    console.log(`[scheduler] Using ${segmentIds.length} segments ${JSON.stringify(segmentIds)} for campaign "${campaign.name}"`);
    
    const allContacts: Contact[] = [];
    const seenEmails = new Set<string>();
    
    for (const segmentId of segmentIds) {
      const segmentContacts = await dynamicSegmentResolver.resolveSegment(segmentId, campaign.brandId || undefined);
      for (const contact of segmentContacts) {
        if (!seenEmails.has(contact.email.toLowerCase())) {
          seenEmails.add(contact.email.toLowerCase());
          allContacts.push(contact);
        }
      }
    }
    
    console.log(`[scheduler] Multi-segment resolved to ${allContacts.length} unique contacts (deduplicated by email)`);
    contacts = allContacts;
  }
  // Single segment targeting (legacy support)
  else if ((campaign as any).segmentId) {
    console.log(`[scheduler] Resolving dynamic segment ${(campaign as any).segmentId} for campaign "${campaign.name}"`);
    contacts = await dynamicSegmentResolver.resolveSegment((campaign as any).segmentId, campaign.brandId || undefined);
  } 
  // Multi-list targeting
  else if ((campaign as any).listIds && (campaign as any).listIds.length > 0) {
    const listIds = (campaign as any).listIds as number[];
    console.log(`[scheduler] Using ${listIds.length} lists ${JSON.stringify(listIds)} for campaign "${campaign.name}"`);
    
    // Fetch contacts from all selected lists and deduplicate by email
    const allContacts: Contact[] = [];
    const seenEmails = new Set<string>();
    
    for (const listId of listIds) {
      const listContacts = await storage.getContactsByListId(listId);
      for (const contact of listContacts) {
        if (!seenEmails.has(contact.email.toLowerCase())) {
          seenEmails.add(contact.email.toLowerCase());
          allContacts.push(contact);
        }
      }
    }
    
    console.log(`[scheduler] Multi-list resolved to ${allContacts.length} unique contacts (deduplicated by email)`);
    contacts = allContacts;
  }
  // Single list targeting (legacy support)
  else if ((campaign as any).listId) {
    console.log(`[scheduler] Using list ${(campaign as any).listId} for campaign "${campaign.name}"`);
    contacts = await storage.getContactsByListId((campaign as any).listId);
  } 
  // Default: all contacts for the brand
  else {
    const allContacts = await storage.getAllContacts();
    contacts = campaign.brandId 
      ? allContacts.filter(c => c.brandId === campaign.brandId)
      : allContacts;
  }
  
  return contacts.filter(contact => isContactEligibleForCampaign(contact, campaign));
}

async function shouldSendCampaign(campaign: Campaign, currentDayOfWeek: string): Promise<boolean> {
  if (!campaign.repeatSchedule || campaign.repeatSchedule === "none") {
    return true;
  }

  if (campaign.repeatSchedule === "daily") {
    return true;
  }

  if (campaign.repeatSchedule === "specific_days") {
    const repeatDays = campaign.repeatDays || [];
    return repeatDays.includes(currentDayOfWeek);
  }

  return true;
}

/**
 * Pure (no-DB) helper: compute the next occurrence Date for a recurring
 * campaign, or `null` if it shouldn't repeat. Extracted so the atomic CAS
 * in `scheduleNextOccurrence` can decide everything in a single SQL UPDATE.
 */
function computeNextOccurrence(campaign: Campaign): Date | null {
  if (!campaign.scheduledAt || !campaign.repeatSchedule || campaign.repeatSchedule === "none") {
    return null;
  }
  const currentScheduled = new Date(campaign.scheduledAt);
  if (campaign.repeatSchedule === "daily") {
    const next = new Date(currentScheduled);
    next.setUTCDate(next.getUTCDate() + 1);
    return next;
  }
  if (campaign.repeatSchedule === "specific_days") {
    const repeatDays = campaign.repeatDays || [];
    if (repeatDays.length === 0) return null;
    return findNextSpecificDay(currentScheduled, repeatDays);
  }
  return null;
}

/**
 * Audit Wave-7 F3 (2026-05-05) + architect follow-up HIGH-2 (2026-05-05):
 *
 * Exported so auto-sender can call it from its 3 completion paths
 * (sending → sent transitions). Returns `true` when the campaign was
 * rolled over to a NEW future occurrence (status atomically transitioned
 * back to 'scheduled' and `scheduledAt` advanced), `false` when it should
 * terminate (no repeat, repeat limit exhausted, unknown repeat type, OR
 * another worker already completed it).
 *
 * The full transition is performed by a SINGLE conditional UPDATE
 * (`WHERE id=? AND status='sending'`) so concurrent workers cannot
 * double-decrement repeatLimit or advance scheduledAt twice. If the CAS
 * loses (rowcount 0), this function reports `false` and the caller MUST
 * NOT issue a follow-up status='sent' write — another worker either
 * already rolled the campaign over or terminated it.
 */
export async function scheduleNextOccurrence(campaign: Campaign): Promise<boolean> {
  const nextScheduled = computeNextOccurrence(campaign);
  if (!nextScheduled) {
    return false;
  }

  // Repeat-limit math. Decrement only happens as part of the same atomic CAS.
  let newRepeatLimit: number | null | undefined = campaign.repeatLimit;
  if (campaign.repeatLimit !== null && campaign.repeatLimit !== undefined && campaign.repeatLimit > 0) {
    newRepeatLimit = campaign.repeatLimit - 1;
    if (newRepeatLimit <= 0) {
      console.log(`[scheduler] Campaign "${campaign.name}" reached repeat limit, no more repeats`);
      return false;
    }
  }

  // Atomic CAS: only succeed if status is still 'sending'. Mirrors the pattern
  // in storage.tryClaimCampaignForSending — single conditional UPDATE in one
  // round-trip is race-free under multi-worker / multi-instance deployments.
  const [rolled] = await db
    .update(campaigns)
    .set({
      scheduledAt: nextScheduled,
      status: "scheduled",
      repeatLimit: newRepeatLimit ?? null,
      updatedAt: new Date(),
    })
    .where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "sending")))
    .returning();

  if (!rolled) {
    console.log(`[scheduler] Campaign "${campaign.name}" rollover lost CAS (status no longer 'sending') — another worker handled it`);
    return false;
  }

  // S8 (2026-05-07, architect round 3): audit this internal status
  // change too. CAS guarantees beforeStatus='sending' on a winning
  // update. Best-effort — failure must not roll back the rollover.
  try {
    await db.insert(auditLog).values({
      userId: null,
      action: "campaign_status_scheduled",
      objectType: "campaign",
      objectId: campaign.id,
      beforeState: { status: "sending", name: campaign.name },
      afterState: { status: "scheduled", name: campaign.name, scheduledAt: nextScheduled.toISOString() },
      ipAddress: "internal:scheduler.scheduleNextOccurrence",
    });
  } catch (e) {
    console.warn(`[audit] scheduleNextOccurrence audit insert failed for campaign ${campaign.id}: ${e instanceof Error ? e.message : String(e)}`);
  }

  console.log(`[scheduler] Scheduling next occurrence of "${campaign.name}" for ${nextScheduled.toISOString()}`);
  return true;
}

function findNextSpecificDay(fromDate: Date, repeatDays: string[]): Date {
  const dayMap: Record<string, number> = {
    SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
  };

  const targetDays = repeatDays.map((d) => dayMap[d]).filter((d) => d !== undefined);
  if (targetDays.length === 0) {
    const result = new Date(fromDate);
    result.setUTCDate(result.getUTCDate() + 1);
    return result;
  }

  const currentDay = fromDate.getUTCDay();
  
  for (let offset = 1; offset <= 7; offset++) {
    const checkDay = (currentDay + offset) % 7;
    if (targetDays.includes(checkDay)) {
      const result = new Date(fromDate);
      result.setUTCDate(result.getUTCDate() + offset);
      return result;
    }
  }

  const result = new Date(fromDate);
  result.setUTCDate(result.getUTCDate() + 7);
  return result;
}

function getDayAbbrev(dayNum: number): string {
  const days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  return days[dayNum] || "MON";
}

export function getSchedulerStatus(): { running: boolean } {
  return { running: schedulerInterval !== null };
}
