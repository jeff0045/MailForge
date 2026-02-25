import { storage } from "../storage";
import { log } from "../index";
import { EmailSender } from "./email-sender";
import { MultiNodeProcessor } from "./multi-node-processor";

const SEND_LOOP_INTERVAL_MS = 5000; // Check every 5 seconds for faster throughput

let isProcessing = false;
const emailSender = new EmailSender();
const multiNodeProcessor = new MultiNodeProcessor();

export async function startAutoSender(): Promise<void> {
  log("Auto-sender started - checking for campaigns every 10 seconds", "auto-sender");
  
  setInterval(async () => {
    if (isProcessing) {
      return;
    }
    
    try {
      isProcessing = true;
      await processAllSendingCampaigns();
    } catch (error) {
      log(`Auto-sender error: ${error}`, "auto-sender");
    } finally {
      isProcessing = false;
    }
  }, SEND_LOOP_INTERVAL_MS);
  
  // Run immediately on startup after a short delay
  setTimeout(async () => {
    if (!isProcessing) {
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
  
  // Sort by priority descending - high priority campaigns (Send Now) get processed first
  sendingCampaigns.sort((a, b) => ((b as any).priority || 0) - ((a as any).priority || 0));
  
  log(`Found ${sendingCampaigns.length} campaign(s) with 'sending' status`, "auto-sender");
  
  for (const campaign of sendingCampaigns) {
    try {
      await processCampaign(campaign);
    } catch (error) {
      log(`Failed to process campaign ${campaign.id}: ${error}`, "auto-sender");
    }
  }
}

async function processCampaign(campaign: any): Promise<void> {
  // First, check total queue count efficiently (SQL COUNT instead of loading all records)
  const totalQueueCount = await storage.getQueueCountByCampaign(campaign.id);
  
  if (!campaign.isTimezoneAware && totalQueueCount > 0 && totalQueueCount !== (campaign.totalRecipients || 0)) {
    await storage.updateCampaign(campaign.id, { totalRecipients: totalQueueCount });
    log(`Synced totalRecipients for campaign ${campaign.id}: ${campaign.totalRecipients || 0} → ${totalQueueCount}`, "auto-sender");
    campaign.totalRecipients = totalQueueCount;
  }
  
  if (totalQueueCount === 0) {
    if (campaign.isTimezoneAware) {
      log(`Campaign ${campaign.id}: timezone-aware campaign with empty queue - waiting for scheduler to queue cohorts`, "auto-sender");
      return;
    }
    
    log(`Queueing contacts for campaign ${campaign.id}: ${campaign.name}`, "auto-sender");
    
    let contacts: any[] = [];
    
    if (campaign.listIds && campaign.listIds.length > 0) {
      // Multi-list targeting: fetch contacts from all selected lists, deduplicate by email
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
      // Single list targeting
      contacts = await storage.getContactsByListId(campaign.listId);
    } else if (campaign.segmentId) {
      // Get contacts from segment (all active contacts for now)
      contacts = await storage.getAllContacts();
    }
    
    const activeContacts = contacts.filter((c: any) => c.status === "active");
    
    let queuedCount = 0;
    for (const contact of activeContacts) {
      const isSuppressed = await storage.getSuppression(contact.email);
      if (isSuppressed) continue;
      
      await storage.createQueueItem({
        campaignId: campaign.id,
        contactId: contact.id,
        status: "pending",
      });
      queuedCount++;
    }
    
    if (queuedCount > 0) {
      await storage.updateCampaign(campaign.id, { 
        totalRecipients: queuedCount,
      });
      log(`Queued ${queuedCount} contacts for campaign ${campaign.id}`, "auto-sender");
    } else {
      // No contacts to send to - mark campaign as sent
      log(`Campaign ${campaign.id} status change: sending -> sent (no contacts to send)`, "auto-sender");
      await storage.updateCampaign(campaign.id, { 
        status: "sent",
        sentAt: new Date(),
      });
      return;
    }
  }
  
  // Process pending/queued/deferred items - check all processable statuses
  const pendingItems = await storage.getQueueByCampaign(campaign.id, "pending", 10000);
  const queuedItems = await storage.getQueueByCampaign(campaign.id, "queued", 10000);
  const deferredItems = await storage.getQueueByCampaign(campaign.id, "deferred", 100000);
  
  // Re-queue deferred items whose retry time has passed (warmup limit deferrals)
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
    
    log(`Campaign ${campaign.id} status change: sending -> sent (completed ${totalQueueCount}/${expectedRecipients})`, "auto-sender");
    await storage.updateCampaign(campaign.id, { 
      status: "sent",
      sentAt: new Date(),
      totalRecipients: totalQueueCount,
    });
    return;
  }
  
  const isPriority = (campaign.priority || 0) >= 10;
  const batchSize = isPriority ? 500 : 200;
  if (isPriority) {
    log(`Processing ${itemsToProcess.length} pending/queued emails for PRIORITY campaign ${campaign.id} (batch: ${batchSize})`, "auto-sender");
  } else {
    log(`Processing ${itemsToProcess.length} pending/queued emails for campaign ${campaign.id}`, "auto-sender");
  }
  
  const result = await multiNodeProcessor.processCampaignQueue(campaign, batchSize);
  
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
    
    log(`Campaign ${campaign.id} status change: sending -> sent (completed ${totalInQueue}/${expectedRecipients})`, "auto-sender");
    await storage.updateCampaign(campaign.id, { 
      status: "sent",
      sentAt: new Date(),
      totalRecipients: totalInQueue,
    });
  } else {
    if (remainingDeferred > 0) {
      log(`Campaign ${campaign.id}: ${remainingPending + remainingQueued} pending/queued, ${remainingDeferred} deferred (waiting for node capacity)`, "auto-sender");
    } else {
      log(`Campaign ${campaign.id}: ${totalRemaining} emails still pending/queued`, "auto-sender");
    }
  }
}
