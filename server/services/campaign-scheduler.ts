import { storage } from "../storage";
import type { Campaign, Contact } from "@shared/schema";
import { Temporal } from "@js-temporal/polyfill";
import { dynamicSegmentResolver } from "./dynamic-segment-resolver";

const SCHEDULER_INTERVAL_MS = 300000;
let schedulerInterval: NodeJS.Timeout | null = null;

const VALID_TIMEZONES = new Set([
  "UTC",
  "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Toronto", "America/Vancouver", "America/Mexico_City",
  "America/Sao_Paulo", "America/Buenos_Aires",
  "Europe/London", "Europe/Paris", "Europe/Berlin", "Europe/Rome",
  "Europe/Madrid", "Europe/Amsterdam", "Europe/Brussels",
  "Europe/Moscow", "Europe/Istanbul",
  "Asia/Tokyo", "Asia/Seoul", "Asia/Shanghai", "Asia/Hong_Kong",
  "Asia/Singapore", "Asia/Dubai", "Asia/Kolkata",
  "Asia/Kathmandu", "Asia/Yangon", "Australia/Adelaide",
  "Australia/Sydney", "Australia/Melbourne", "Australia/Perth",
  "Pacific/Auckland", "Pacific/Honolulu", "Pacific/Chatham",
]);

export async function startCampaignScheduler(): Promise<void> {
  if (schedulerInterval) {
    return;
  }

  console.log("[scheduler] Starting campaign scheduler (hourly cohort-based with IANA timezones)");

  schedulerInterval = setInterval(async () => {
    try {
      await checkScheduledCampaigns();
      await processTimezoneAwareCampaigns();
    } catch (error) {
      console.error("[scheduler] Error checking scheduled campaigns:", error);
    }
  }, SCHEDULER_INTERVAL_MS);

  // Run immediately on startup
  await checkScheduledCampaigns();
  await processTimezoneAwareCampaigns();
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
        console.log(`[scheduler] Triggering campaign "${campaign.name}" (ID: ${campaign.id})`);
        
        await storage.updateCampaign(campaign.id, { status: "sending" });

        if (campaign.repeatSchedule && campaign.repeatSchedule !== "none") {
          await scheduleNextOccurrence(campaign);
        }
      }
    }
  }
}

async function processTimezoneAwareCampaigns(): Promise<void> {
  const campaigns = await storage.getCampaigns();
  const nowInstant = Temporal.Now.instant();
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
      await storage.updateCampaign(campaign.id, { 
        status: "sending",
        totalRecipients: contacts.length,
      });
      console.log(`[scheduler] Campaign "${campaign.name}" status → sending, totalRecipients set to ${contacts.length} from list`);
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
        const localNow = nowInstant.toZonedDateTimeISO(timezone);
        const localHour = localNow.hour;
        const localDate = localNow.toPlainDate().toString();
        const localDayOfWeek = getDayAbbrev(localNow.dayOfWeek % 7);
        
        const handleMissed = campaign.handleMissedWindow || "wait_next_day";
        
        // Check if we should process this timezone cohort
        let shouldProcessCohort = false;
        
        if (localHour === targetHour) {
          shouldProcessCohort = true;
          if (handleMissed === "wait_next_day" && localNow.minute > 30) {
            shouldProcessCohort = false;
          }
        } else if (handleMissed === "wait_next_day" && isOneTime && campaign.status === "sending") {
          const contactLocalDate = Temporal.PlainDate.from(localDate);
          const campaignStartDate = Temporal.PlainDate.from(targetDateStr);
          if (Temporal.PlainDate.compare(contactLocalDate, campaignStartDate) > 0) {
            shouldProcessCohort = true;
            console.log(`[scheduler] Rescue send: one-time campaign "${campaign.name}" missed window in ${timezone} (date ${localDate} > ${targetDateStr}) - sending now`);
          } else if (Temporal.PlainDate.compare(contactLocalDate, campaignStartDate) === 0 
            && (localHour > targetHour + 2)) {
            shouldProcessCohort = true;
            console.log(`[scheduler] Rescue send: one-time campaign "${campaign.name}" missed ${targetHour}:00 by 2+ hours in ${timezone} (now ${localHour}:${String(localNow.minute).padStart(2, '0')}) - sending now`);
          }
        } else if (handleMissed === "send_now") {
          // "Send immediately" mode: Automatically send to timezones where target time has ALREADY passed TODAY
          // This ensures contacts don't miss emails just because the scheduled date is in the future
          const campaignStartDate = Temporal.PlainDate.from(targetDateStr);
          const contactLocalDate = Temporal.PlainDate.from(localDate);
          const dateComparison = Temporal.PlainDate.compare(contactLocalDate, campaignStartDate);
          
          if (isOneTime) {
            // SMART AUTO-SEND: If target time has already passed TODAY in this timezone, send immediately
            // This works regardless of the scheduledAt date
            if (localHour > targetHour || (localHour === targetHour && localNow.minute > 30)) {
              // Target time has passed today in this timezone - send now
              shouldProcessCohort = true;
              console.log(`[scheduler] Auto-send: ${timezone} local time ${localHour}:${localNow.minute} > target ${targetHour}:00 - sending NOW`);
            } else if (dateComparison > 0) {
              // Scheduled date has completely passed - send now
              shouldProcessCohort = true;
              console.log(`[scheduler] Catch-up: ${timezone} date ${localDate} > target ${targetDateStr} - sending now`);
            }
          } else {
            // For recurring: check if we're past the target hour today
            if (localHour > targetHour) {
              const shouldRun = await shouldSendCampaign(campaign, localDayOfWeek);
              if (shouldRun) {
                shouldProcessCohort = true;
                console.log(`[scheduler] Catch-up (recurring): ${timezone} is at hour ${localHour}, target was ${targetHour} - sending now`);
              }
            }
          }
        }
        
        if (!shouldProcessCohort) continue;
        
        // Additional date checks for one-time campaigns (but skip if send_now mode caught up)
        if (isOneTime && localHour === targetHour && handleMissed !== "send_now") {
          if (localDate !== targetDateStr) continue;
        } else if (!isOneTime && localHour === targetHour) {
          const campaignStartDate = Temporal.PlainDate.from(targetDateStr);
          const contactLocalDate = Temporal.PlainDate.from(localDate);
          if (Temporal.PlainDate.compare(contactLocalDate, campaignStartDate) < 0) continue;
          
          const shouldRun = await shouldSendCampaign(campaign, localDayOfWeek);
          if (!shouldRun) continue;
        }
        
        let queuedCount = 0;
        const batchSize = 2000;
        
        for (let i = 0; i < tzContacts.length; i += batchSize) {
          const batch = tzContacts.slice(i, i + batchSize);
          
          for (const contact of batch) {
            try {
              const alreadyQueued = await storage.wasContactQueuedToday(campaign.id, contact.id);
              if (alreadyQueued) continue;
              
              await storage.createQueueItem({
                campaignId: campaign.id,
                contactId: contact.id,
                status: "queued",
                scheduledSendTime: nowDate,
              });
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
  if (contactTz && VALID_TIMEZONES.has(contactTz)) {
    return contactTz;
  }
  return VALID_TIMEZONES.has(fallback) ? fallback : "UTC";
}

async function getContactsForCampaign(campaign: Campaign): Promise<Contact[]> {
  let contacts: Contact[];
  
  // Use dynamic segment resolver for segment-based campaigns (enterprise-grade real-time evaluation)
  if ((campaign as any).segmentId) {
    console.log(`[scheduler] Resolving dynamic segment ${(campaign as any).segmentId} for campaign "${campaign.name}"`);
    contacts = await dynamicSegmentResolver.resolveSegment((campaign as any).segmentId, campaign.brandId || undefined);
  } 
  // Multi-list targeting (new feature: select multiple lists)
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
  
  // Filter for active status only
  return contacts.filter(c => c.status === "active");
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

async function scheduleNextOccurrence(campaign: Campaign): Promise<void> {
  if (!campaign.scheduledAt || !campaign.repeatSchedule) {
    return;
  }

  if (campaign.repeatLimit !== null && campaign.repeatLimit !== undefined && campaign.repeatLimit > 0) {
    const newLimit = campaign.repeatLimit - 1;
    if (newLimit <= 0) {
      console.log(`[scheduler] Campaign "${campaign.name}" reached repeat limit, no more repeats`);
      return;
    }
    await storage.updateCampaign(campaign.id, { repeatLimit: newLimit });
  }

  const currentScheduled = new Date(campaign.scheduledAt);
  let nextScheduled: Date;

  if (campaign.repeatSchedule === "daily") {
    nextScheduled = new Date(currentScheduled);
    nextScheduled.setUTCDate(nextScheduled.getUTCDate() + 1);
  } else if (campaign.repeatSchedule === "specific_days") {
    const repeatDays = campaign.repeatDays || [];
    if (repeatDays.length === 0) {
      return;
    }

    nextScheduled = findNextSpecificDay(currentScheduled, repeatDays);
  } else {
    return;
  }

  console.log(`[scheduler] Scheduling next occurrence of "${campaign.name}" for ${nextScheduled.toISOString()}`);
  
  await storage.updateCampaign(campaign.id, {
    scheduledAt: nextScheduled,
    status: "scheduled",
  });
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
