import { storage } from "../storage";
import { Contact, EscalationLifecycle, EscalationEmail, EscalationOffer, LifecycleType } from "@shared/schema";

const NO_DEPOSIT_LIFECYCLE: EscalationOffer[] = [
  { day: 1, offer: "200% + 100FS", promoCode: "BONUS1", phase: "welcome" },
  { day: 2, offer: "200% + 100FS", promoCode: "BONUS1", phase: "welcome" },
  { day: 3, offer: "200% + 100FS", promoCode: "BONUS1", phase: "welcome" },
  { day: 4, offer: "200% + 100FS", promoCode: "BONUS1", phase: "welcome" },
  { day: 5, offer: "200% + 100FS", promoCode: "BONUS1", phase: "persistence" },
  { day: 6, offer: "200% + 100FS", promoCode: "BONUS1", phase: "persistence" },
  { day: 7, offer: "200% + 100FS", promoCode: "BONUS1", phase: "persistence" },
  { day: 8, offer: "250% Bonus", promoCode: "BOOST250", phase: "hook" },
  { day: 9, offer: "20 Free Spins (No Deposit)", promoCode: "20FS", phase: "hook" },
  { day: 11, offer: "300% Bonus", promoCode: "MEGA300", phase: "high_stakes" },
  { day: 12, offer: "300% + 100FS", promoCode: "MEGA300", phase: "high_stakes" },
  { day: 13, offer: "300% + 100FS", promoCode: "MEGA300", phase: "high_stakes" },
  { day: 14, offer: "20 Free Spins (No Deposit)", promoCode: "20FS", phase: "hook" },
  { day: 15, offer: "400% Bonus", promoCode: "ULTRA400", phase: "fomo" },
  { day: 17, offer: "400% Bonus", promoCode: "ULTRA400", phase: "fomo" },
  { day: 21, offer: "500% + 100FS", promoCode: "GRAND500", phase: "last_resort" },
  { day: 28, offer: "500% + 100FS", promoCode: "GRAND500", phase: "last_resort" },
  { day: 35, offer: "500% + 100FS", promoCode: "GRAND500", phase: "last_resort" },
  { day: 42, offer: "500% + 100FS", promoCode: "GRAND500", phase: "last_resort" },
];

const FTD_LIFECYCLE: EscalationOffer[] = [
  { day: 1, offer: "1st Deposit 200% + 100FS", promoCode: "WELCOME", phase: "welcome" },
  { day: 2, offer: "2nd Deposit 100% + 100FS", promoCode: "2ST100", phase: "persistence" },
  { day: 3, offer: "2nd Deposit 100% + 100FS", promoCode: "2ST100", phase: "persistence" },
  { day: 5, offer: "77 Free Spins Weekly", promoCode: "HAPPY", phase: "hook" },
  { day: 7, offer: "3rd Deposit 75% + 50FS", promoCode: "3RD75", phase: "high_stakes" },
];

const AFFILIATE_DAY_LIMIT = 14;

// ── Engagement gate for the no-deposit escalation ladder (audit 2026-08-08) ──
// Prod data: 62% of the trailing-14d audience had NEVER opened any email, ever,
// while the escalation ladder blasted them daily — near-zero real opens, all
// the complaint risk. The gate keeps the welcome/persistence phases (day <
// ESCALATION_GATE_START_DAY, default 8) untouched so brand-new signups always
// receive the early ladder, but from the "hook" phase onward it requires the
// contact to have shown ANY engagement signal (lastInteractionAt set by an
// open/click, or a positive leadScore).
//
// Rollout mirrors CAPACITY_DEFER_MODE (same convention, same reasons):
//   off     — gate bypassed entirely, legacy behavior
//   log     — compute + count what WOULD be skipped, but still send (default)
//   enforce — actually skip unengaged contacts past the start day
// Guard: script/test-escalation-engagement-gate.ts
export type EngagementGateMode = "off" | "log" | "enforce";
export function getEngagementGateMode(): EngagementGateMode {
  const v = (process.env.ESCALATION_ENGAGEMENT_GATE || "log").toLowerCase();
  if (v === "off" || v === "log" || v === "enforce") return v;
  return "log";
}
export function getEngagementGateStartDay(): number {
  const raw = parseInt(process.env.ESCALATION_GATE_START_DAY || "", 10);
  return Number.isFinite(raw) && raw >= 1 && raw <= 42 ? raw : 8;
}
// Pure + exported so the regression guard can test the decision table without a DB.
export function isContactEngaged(contact: Pick<Contact, "lastInteractionAt" | "leadScore">): boolean {
  return contact.lastInteractionAt != null || (contact.leadScore ?? 0) > 0;
}
// Pure gate decision: returns true when the send should be SKIPPED under enforce.
// `hadPriorLadderSend` (architect review 2026-08-08): a contact is only gated
// once the ladder has actually sent to them before (lifecycle.lastOfferDay set).
// Contacts entering the ladder late (imported past day 8, tracking outage,
// capacity-deferred early sends) always get their first send — never suppressed
// on zero evidence.
export function shouldGateEscalationSend(
  contact: Pick<Contact, "lastInteractionAt" | "leadScore">,
  offerDay: number,
  hadPriorLadderSend: boolean,
  startDay: number = getEngagementGateStartDay(),
): boolean {
  return hadPriorLadderSend && offerDay >= startDay && !isContactEngaged(contact);
}
const HIGH_RISK_AFFILIATES = ["aff_hunter", "bonus_seeker", "free_spin_farm"];
const VIP_THRESHOLD = 288; // VIP status when totalDeposited > 288
const WEEKLY_HAPPY_PROMO: EscalationOffer = { 
  day: 0, 
  offer: "77 Free Spins Weekly", 
  promoCode: "HAPPY", 
  phase: "retention" 
};

class EscalationEngine {
  
  getNoDepositOffer(daysSinceRegistration: number): EscalationOffer | null {
    return NO_DEPOSIT_LIFECYCLE.find(o => o.day === daysSinceRegistration) || null;
  }

  getFtdOffer(daysSinceFtd: number): EscalationOffer | null {
    return FTD_LIFECYCLE.find(o => o.day === daysSinceFtd) || null;
  }

  calculateDaysSince(date: Date): number {
    const now = new Date();
    const diffTime = Math.abs(now.getTime() - date.getTime());
    return Math.floor(diffTime / (1000 * 60 * 60 * 24));
  }

  isMonday(): boolean {
    return new Date().getDay() === 1;
  }

  isVip(contact: Contact): boolean {
    const totalDeposited = parseFloat(String(contact.totalDeposited || 0));
    return totalDeposited > VIP_THRESHOLD;
  }

  isBonusHunter(contact: Contact): boolean {
    const totalBonuses = parseFloat(String(contact.totalBonuses || 0));
    const totalDeposited = parseFloat(String(contact.totalDeposited || 0));
    return totalBonuses > totalDeposited && totalDeposited > 0;
  }

  isHighRiskAffiliate(affiliateId: string | null): boolean {
    if (!affiliateId) return false;
    return HIGH_RISK_AFFILIATES.some(a => affiliateId.toLowerCase().includes(a));
  }

  async detectAndUpdateBonusHunters(brandId?: number): Promise<{
    detected: number;
    shieldActivated: number;
  }> {
    const contacts = await storage.getAllContacts();
    const filtered = brandId ? contacts.filter(c => c.brandId === brandId) : contacts;
    
    let detected = 0;
    let shieldActivated = 0;
    
    for (const contact of filtered) {
      if (this.isBonusHunter(contact)) {
        detected++;
        if (contact.financialSegment !== "BonusHunter" || contact.promoEligible === true) {
          await storage.updateContact(contact.id, {
            financialSegment: "BonusHunter",
            promoEligible: false,
          });
          shieldActivated++;
          console.log(`[escalation-engine] Shield activated for BonusHunter: ${contact.email}`);
        }
      }
    }
    
    return { detected, shieldActivated };
  }

  async detectAndUpdateVips(brandId?: number): Promise<{
    detected: number;
    upgraded: number;
  }> {
    const contacts = await storage.getAllContacts();
    const filtered = brandId ? contacts.filter(c => c.brandId === brandId) : contacts;
    
    let detected = 0;
    let upgraded = 0;
    
    for (const contact of filtered) {
      if (this.isVip(contact)) {
        detected++;
        if (contact.financialSegment !== "VIP") {
          await storage.updateContact(contact.id, {
            financialSegment: "VIP",
          });
          upgraded++;
          console.log(`[escalation-engine] VIP status granted: ${contact.email} (${contact.totalDeposited})`);
        }
      }
    }
    
    return { detected, upgraded };
  }

  async processMondayHappyPromo(brandId?: number): Promise<{
    eligible: number;
    queued: number;
  }> {
    if (!this.isMonday()) {
      return { eligible: 0, queued: 0 };
    }
    
    console.log(`[escalation-engine] Processing Monday HAPPY promo`);
    const contacts = await storage.getAllContacts();
    const filtered = brandId ? contacts.filter(c => c.brandId === brandId) : contacts;
    
    let eligible = 0;
    let queued = 0;
    
    for (const contact of filtered) {
      const totalDeposited = parseFloat(String(contact.totalDeposited || 0));
      if (totalDeposited <= 0) continue;
      if (contact.status !== "active") continue;
      if (contact.marketingStatus !== "Active") continue;
      if (!contact.promoEligible) continue;
      
      eligible++;
      
      const lifecycle = await storage.getActiveEscalationLifecycle(contact.id, "ftd");
      if (lifecycle) {
        await storage.createEscalationEmail({
          lifecycleId: lifecycle.id,
          contactId: contact.id,
          brandId: contact.brandId || undefined,
          lifecycleDay: 0,
          offer: WEEKLY_HAPPY_PROMO.offer,
          promoCode: WEEKLY_HAPPY_PROMO.promoCode || null,
          phase: WEEKLY_HAPPY_PROMO.phase,
          status: "pending",
        });
        queued++;
      }
    }
    
    console.log(`[escalation-engine] Monday HAPPY: ${eligible} eligible, ${queued} queued`);
    return { eligible, queued };
  }

  shouldApplyAffiliateLimit(contact: Contact, lifecycle: EscalationLifecycle): boolean {
    if (lifecycle.affiliateLimitApplied) return true;
    if (!contact.affiliateId) return false;
    return this.isHighRiskAffiliate(contact.affiliateId);
  }

  async scanNoDepositContacts(brandId?: number): Promise<{
    eligible: Contact[];
    skipped: { contact: Contact; reason: string }[];
  }> {
    const contacts = await storage.getAllContacts();
    const filtered = brandId ? contacts.filter(c => c.brandId === brandId) : contacts;
    
    const eligible: Contact[] = [];
    const skipped: { contact: Contact; reason: string }[] = [];
    
    for (const contact of filtered) {
      if (parseFloat(String(contact.totalDeposited || 0)) > 0) {
        skipped.push({ contact, reason: "has_deposits" });
        continue;
      }
      
      if (contact.status !== "active") {
        skipped.push({ contact, reason: `status_${contact.status}` });
        continue;
      }
      
      if (contact.marketingStatus !== "Active") {
        skipped.push({ contact, reason: `marketing_${contact.marketingStatus}` });
        continue;
      }
      
      eligible.push(contact);
    }
    
    return { eligible, skipped };
  }

  async processNoDepositLifecycle(brandId?: number): Promise<{
    processed: number;
    emailsQueued: number;
    conversions: number;
    errors: string[];
  }> {
    console.log(`[escalation-engine] Processing No-Deposit lifecycle for brand ${brandId || "all"}`);
    
    const { eligible, skipped } = await this.scanNoDepositContacts(brandId);
    console.log(`[escalation-engine] Found ${eligible.length} eligible, ${skipped.length} skipped`);
    
    let processed = 0;
    let emailsQueued = 0;
    let conversions = 0;
    let gateSkipped = 0;
    const errors: string[] = [];
    
    for (const contact of eligible) {
      try {
        const daysSinceReg = this.calculateDaysSince(new Date(contact.createdAt));
        const offer = this.getNoDepositOffer(daysSinceReg);
        
        if (!offer) continue;
        
        if (this.isHighRiskAffiliate(contact.affiliateId) && daysSinceReg > AFFILIATE_DAY_LIMIT) {
          console.log(`[escalation-engine] Skipping ${contact.email} - affiliate limit (Day ${daysSinceReg})`);
          continue;
        }
        
        let lifecycle = await storage.getActiveEscalationLifecycle(contact.id, "no_deposit");
        
        if (!lifecycle) {
          lifecycle = await storage.createEscalationLifecycle({
            contactId: contact.id,
            brandId: contact.brandId || undefined,
            lifecycleType: "no_deposit",
            currentDay: daysSinceReg,
            status: "active",
            startedAt: new Date(contact.createdAt),
            affiliateLimitApplied: this.isHighRiskAffiliate(contact.affiliateId),
          });
        }
        
        if (lifecycle.lastOfferDay === daysSinceReg) {
          continue;
        }

        // Engagement gate (see header comment). Placed AFTER the lastOfferDay
        // dedupe so log-mode counts reflect real would-be sends only.
        const gateMode = getEngagementGateMode();
        if (gateMode !== "off" && shouldGateEscalationSend(contact, offer.day, lifecycle.lastOfferDay != null)) {
          gateSkipped++;
          if (gateMode === "enforce") {
            continue;
          }
          // log mode: fall through and still send
        }

        const escalationEmail = await storage.createEscalationEmail({
          lifecycleId: lifecycle.id,
          contactId: contact.id,
          brandId: contact.brandId || undefined,
          lifecycleDay: daysSinceReg,
          offer: offer.offer,
          promoCode: offer.promoCode || null,
          phase: offer.phase,
          status: "pending",
        });
        
        await storage.updateEscalationLifecycle(lifecycle.id, {
          currentDay: daysSinceReg,
          lastOffer: offer.offer,
          lastOfferDay: daysSinceReg,
          nextScheduledAt: new Date(),
        });
        
        emailsQueued++;
        processed++;
        
        console.log(`[escalation-engine] Queued ${offer.offer} for ${contact.email} (Day ${daysSinceReg})`);
        
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        errors.push(`Contact ${contact.id}: ${errMsg}`);
      }
    }
    
    if (gateSkipped > 0) {
      const mode = getEngagementGateMode();
      console.log(
        `[escalation-engine] Engagement gate (${mode}): ${gateSkipped} unengaged contact(s) past day ${getEngagementGateStartDay()}${mode === "enforce" ? " skipped" : " WOULD be skipped (log mode — still sent)"}`,
      );
    }
    return { processed, emailsQueued, conversions, errors };
  }

  async handleDepositInterceptor(contactId: number, depositAmount: number): Promise<{
    noDepositStopped: boolean;
    ftdStarted: boolean;
    lifecycle?: EscalationLifecycle;
  }> {
    console.log(`[escalation-engine] Deposit interceptor triggered for contact ${contactId}: $${depositAmount}`);
    
    const noDepositLifecycle = await storage.getActiveEscalationLifecycle(contactId, "no_deposit");
    let noDepositStopped = false;
    let ftdStarted = false;
    let lifecycle: EscalationLifecycle | undefined;
    
    if (noDepositLifecycle) {
      await storage.updateEscalationLifecycle(noDepositLifecycle.id, {
        status: "converted",
        convertedAt: new Date(),
      });
      noDepositStopped = true;
      console.log(`[escalation-engine] Stopped No-Deposit lifecycle for contact ${contactId}`);
    }
    
    const existingFtd = await storage.getActiveEscalationLifecycle(contactId, "ftd");
    if (!existingFtd) {
      const contact = await storage.getContact(contactId);
      lifecycle = await storage.createEscalationLifecycle({
        contactId: contactId,
        brandId: contact?.brandId || undefined,
        lifecycleType: "ftd",
        currentDay: 1,
        status: "active",
        startedAt: new Date(),
      });
      ftdStarted = true;
      console.log(`[escalation-engine] Started FTD lifecycle for contact ${contactId}`);
    }
    
    return { noDepositStopped, ftdStarted, lifecycle };
  }

  async processFtdLifecycle(brandId?: number): Promise<{
    processed: number;
    emailsQueued: number;
    errors: string[];
  }> {
    console.log(`[escalation-engine] Processing FTD lifecycle for brand ${brandId || "all"}`);
    
    const lifecycles = await storage.getActiveEscalationLifecycles("ftd", brandId);
    let processed = 0;
    let emailsQueued = 0;
    const errors: string[] = [];
    
    for (const lifecycle of lifecycles) {
      try {
        const contact = await storage.getContact(lifecycle.contactId);
        if (!contact) continue;
        
        if (contact.status !== "active" || contact.marketingStatus !== "Active") {
          await storage.updateEscalationLifecycle(lifecycle.id, {
            status: "cancelled",
            cancelReason: "blocked",
          });
          continue;
        }
        
        const daysSinceStart = this.calculateDaysSince(new Date(lifecycle.startedAt));
        const offer = this.getFtdOffer(daysSinceStart);
        
        if (!offer) {
          if (daysSinceStart > 7) {
            await storage.updateEscalationLifecycle(lifecycle.id, {
              status: "completed",
              completedAt: new Date(),
            });
          }
          continue;
        }
        
        if (lifecycle.lastOfferDay === daysSinceStart) {
          continue;
        }
        
        await storage.createEscalationEmail({
          lifecycleId: lifecycle.id,
          contactId: contact.id,
          brandId: contact.brandId || undefined,
          lifecycleDay: daysSinceStart,
          offer: offer.offer,
          promoCode: offer.promoCode || null,
          phase: offer.phase,
          status: "pending",
        });
        
        await storage.updateEscalationLifecycle(lifecycle.id, {
          currentDay: daysSinceStart,
          lastOffer: offer.offer,
          lastOfferDay: daysSinceStart,
        });
        
        emailsQueued++;
        processed++;
        
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        errors.push(`Lifecycle ${lifecycle.id}: ${errMsg}`);
      }
    }
    
    return { processed, emailsQueued, errors };
  }

  async getEscalationStats(brandId?: number): Promise<{
    noDeposit: { active: number; converted: number; completed: number };
    ftd: { active: number; converted: number; completed: number };
    emailsQueued: number;
    emailsSent: number;
    conversionsByDay: Record<number, number>;
  }> {
    const lifecycles = await storage.getEscalationLifecycles(brandId);
    const emails = await storage.getEscalationEmails(brandId);
    
    const stats = {
      noDeposit: { active: 0, converted: 0, completed: 0 },
      ftd: { active: 0, converted: 0, completed: 0 },
      emailsQueued: 0,
      emailsSent: 0,
      conversionsByDay: {} as Record<number, number>,
    };
    
    for (const lc of lifecycles) {
      const type = lc.lifecycleType as "no_deposit" | "ftd";
      const bucket = type === "no_deposit" ? stats.noDeposit : stats.ftd;
      
      if (lc.status === "active") bucket.active++;
      else if (lc.status === "converted") bucket.converted++;
      else if (lc.status === "completed") bucket.completed++;
    }
    
    for (const email of emails) {
      if (email.status === "pending") stats.emailsQueued++;
      else if (email.status === "sent" || email.status === "opened" || email.status === "clicked") stats.emailsSent++;
      
      if (email.status === "converted" && email.lifecycleDay) {
        stats.conversionsByDay[email.lifecycleDay] = (stats.conversionsByDay[email.lifecycleDay] || 0) + 1;
      }
    }
    
    return stats;
  }

  getLifecycleMap(): { noDeposit: EscalationOffer[]; ftd: EscalationOffer[] } {
    return {
      noDeposit: NO_DEPOSIT_LIFECYCLE,
      ftd: FTD_LIFECYCLE,
    };
  }
}

export const escalationEngine = new EscalationEngine();
