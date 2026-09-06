import { storage } from "../storage";
import type { SendingDomain, Event } from "@shared/schema";
import { getWarmupStepFromTotalSent } from "@shared/schema";

export interface WarmupScheduleEntry {
  day: number;
  limit: number;
  phase: string;
}

/**
 * 2026-Compliant Warmup Schedule
 * 
 * Based on modern email deliverability standards from Google, Yahoo, and Microsoft:
 * - Slower ramp-up: 10-20% daily increase instead of doubling
 * - Extended timeline: 60 days to reach high volume
 * - Engagement-focused: Requires positive engagement signals
 * - Bulk sender threshold: 5,000 emails/day triggers strict requirements
 * 
 * Reference: Google's Bulk Sender Guidelines 2026
 */
const WARMUP_SCHEDULE: WarmupScheduleEntry[] = [
  // Phase 1: Foundation (Days 1-14) - Building initial reputation
  { day: 1, limit: 10, phase: "foundation" },
  { day: 2, limit: 15, phase: "foundation" },
  { day: 3, limit: 20, phase: "foundation" },
  { day: 4, limit: 25, phase: "foundation" },
  { day: 5, limit: 35, phase: "foundation" },
  { day: 6, limit: 45, phase: "foundation" },
  { day: 7, limit: 60, phase: "foundation" },
  { day: 8, limit: 75, phase: "foundation" },
  { day: 9, limit: 90, phase: "foundation" },
  { day: 10, limit: 110, phase: "foundation" },
  { day: 11, limit: 130, phase: "foundation" },
  { day: 12, limit: 155, phase: "foundation" },
  { day: 13, limit: 180, phase: "foundation" },
  { day: 14, limit: 210, phase: "foundation" },
  
  // Phase 2: Growth (Days 15-30) - Steady increase with engagement validation
  { day: 15, limit: 250, phase: "growth" },
  { day: 16, limit: 290, phase: "growth" },
  { day: 17, limit: 340, phase: "growth" },
  { day: 18, limit: 400, phase: "growth" },
  { day: 19, limit: 470, phase: "growth" },
  { day: 20, limit: 550, phase: "growth" },
  { day: 21, limit: 640, phase: "growth" },
  { day: 22, limit: 750, phase: "growth" },
  { day: 23, limit: 870, phase: "growth" },
  { day: 24, limit: 1000, phase: "growth" },
  { day: 25, limit: 1150, phase: "growth" },
  { day: 26, limit: 1320, phase: "growth" },
  { day: 27, limit: 1520, phase: "growth" },
  { day: 28, limit: 1750, phase: "growth" },
  { day: 29, limit: 2000, phase: "growth" },
  { day: 30, limit: 2300, phase: "growth" },
  
  // Phase 3: Scaling (Days 31-45) - Approaching bulk sender threshold
  { day: 31, limit: 2650, phase: "scaling" },
  { day: 32, limit: 3050, phase: "scaling" },
  { day: 33, limit: 3500, phase: "scaling" },
  { day: 34, limit: 4000, phase: "scaling" },
  { day: 35, limit: 4500, phase: "scaling" },
  { day: 36, limit: 5000, phase: "scaling" }, // Bulk sender threshold - strict rules apply
  { day: 37, limit: 5500, phase: "scaling" },
  { day: 38, limit: 6000, phase: "scaling" },
  { day: 39, limit: 6600, phase: "scaling" },
  { day: 40, limit: 7200, phase: "scaling" },
  { day: 41, limit: 7900, phase: "scaling" },
  { day: 42, limit: 8600, phase: "scaling" },
  { day: 43, limit: 9400, phase: "scaling" },
  { day: 44, limit: 10200, phase: "scaling" },
  { day: 45, limit: 11000, phase: "scaling" },
  
  // Phase 4: Maturity (Days 46-60) - Full volume with established reputation
  { day: 46, limit: 12000, phase: "maturity" },
  { day: 47, limit: 13000, phase: "maturity" },
  { day: 48, limit: 14000, phase: "maturity" },
  { day: 49, limit: 15000, phase: "maturity" },
  { day: 50, limit: 16000, phase: "maturity" },
  { day: 51, limit: 17500, phase: "maturity" },
  { day: 52, limit: 19000, phase: "maturity" },
  { day: 53, limit: 20500, phase: "maturity" },
  { day: 54, limit: 22000, phase: "maturity" },
  { day: 55, limit: 24000, phase: "maturity" },
  { day: 56, limit: 26000, phase: "maturity" },
  { day: 57, limit: 28000, phase: "maturity" },
  { day: 58, limit: 30000, phase: "maturity" },
  { day: 59, limit: 32000, phase: "maturity" },
  { day: 60, limit: 35000, phase: "maturity" },
];

/**
 * 2026 "Trust-First" Engagement Thresholds
 * Week-by-week target metrics for quality-focused warmup
 */
const WEEKLY_ENGAGEMENT_TARGETS: Record<number, { minOpenRate: number; maxComplaintRate: number }> = {
  1: { minOpenRate: 40, maxComplaintRate: 0 },      // Most engaged only
  2: { minOpenRate: 35, maxComplaintRate: 0.05 },   // 60-day engaged
  3: { minOpenRate: 30, maxComplaintRate: 0.08 },   // 90-day engaged
  4: { minOpenRate: 25, maxComplaintRate: 0.1 },    // Full active list
  5: { minOpenRate: 20, maxComplaintRate: 0.1 },    // Adding older subs
  6: { minOpenRate: 18, maxComplaintRate: 0.1 },    // Approaching bulk
  7: { minOpenRate: 15, maxComplaintRate: 0.1 },    // Bulk threshold
  8: { minOpenRate: 15, maxComplaintRate: 0.1 },    // Full volume
};

/**
 * 2026 Engagement Thresholds
 * Modern providers require higher engagement rates
 */
const ENGAGEMENT_THRESHOLDS = {
  pauseBelow: 15,           // Pause if engagement score drops below 15%
  slowdownBelow: 40,        // Reduce limits if below 40%
  normalAbove: 60,          // Maintain current pace above 60%
  speedupAbove: 80,         // Can accelerate above 80%
  minOpenRate: 10,          // Minimum 10% open rate required
  minOpenRateForBulk: 15,   // 15% open rate required above 5k/day (bulk sender)
};

/**
 * Get the week number from warmup day
 */
function getWarmupWeek(day: number): number {
  return Math.min(8, Math.ceil(day / 7));
}

/**
 * 2026 Bounce/Complaint Limits
 * Stricter than previous years per Google/Yahoo requirements
 */
const BOUNCE_COMPLAINT_LIMITS = {
  bounceRatePause: 5,       // Pause at 5% bounce (was 10%)
  bounceRateSlowdown: 2,    // Slowdown at 2% bounce (was 5%)
  complaintRatePause: 0.1,  // Pause at 0.1% complaints (Google's 2026 limit)
  complaintRateSlowdown: 0.05, // Slowdown at 0.05%
  spamRatePause: 0.3,       // Spam rate limit per Google
};

/**
 * Bulk Sender Threshold
 * As of 2026, sending >5,000 emails/day to Gmail/Yahoo triggers stricter rules
 */
const BULK_SENDER_THRESHOLD = 5000;

export interface WarmupMetrics {
  bounceRate: number;
  complaintRate: number;
  openRate: number;
  clickRate: number;
  engagementScore: number;
  replyRate: number;
  unsubscribeRate: number;
  isBulkSender: boolean;
}

export class WarmupScheduler {
  private isRunning = false;
  private intervalId: NodeJS.Timeout | null = null;

  getSchedule(): WarmupScheduleEntry[] {
    return WARMUP_SCHEDULE;
  }

  getThresholds() {
    return {
      engagement: ENGAGEMENT_THRESHOLDS,
      bounceComplaint: BOUNCE_COMPLAINT_LIMITS,
      bulkSenderThreshold: BULK_SENDER_THRESHOLD,
    };
  }

  getDailyLimitForDay(day: number): number {
    // Floor: a domain inserted with day<=0 used to return 0, which silently
    // froze the domain (zero soft limit → no campaign selects it → audit
    // never fires). Floor to day-1 so the warmup-pipeline cron always has
    // a non-zero budget to start ramping from. The actual gentle-start is
    // already enforced by the cron only stepping through day 1, 2, 3, ...
    if (day <= 0) {
      const day1 = WARMUP_SCHEDULE.find(e => e.day === 1);
      return day1?.limit || 10;
    }
    if (day >= WARMUP_SCHEDULE.length) {
      return WARMUP_SCHEDULE[WARMUP_SCHEDULE.length - 1].limit;
    }
    const entry = WARMUP_SCHEDULE.find(e => e.day === day);
    return entry?.limit || 0;
  }

  getPhaseForDay(day: number): string {
    if (day <= 0) return "not_started";
    if (day >= WARMUP_SCHEDULE.length) {
      return "complete";
    }
    const entry = WARMUP_SCHEDULE.find(e => e.day === day);
    return entry?.phase || "unknown";
  }

  async startWarmup(domainId: number): Promise<SendingDomain | undefined> {
    const domain = await storage.getDomain(domainId);
    if (!domain) return undefined;

    const initialLimit = this.getDailyLimitForDay(1);
    
    const updated = await storage.updateDomain(domainId, {
      warmupStatus: "warming",
      warmupDay: 1,
      warmupStartedAt: new Date(),
      softDailyLimit: initialLimit,
      hardDailyLimit: Math.floor(initialLimit * 1.2), // Reduced buffer from 1.5x to 1.2x
    });

    console.log(`[WarmupScheduler] Started warmup for domain ${domain.domain} (ID: ${domainId})`);
    return updated;
  }

  async pauseWarmup(domainId: number, reason: string): Promise<SendingDomain | undefined> {
    const domain = await storage.getDomain(domainId);
    if (!domain) return undefined;

    const updated = await storage.updateDomain(domainId, {
      warmupStatus: "paused",
    });

    console.log(`[WarmupScheduler] Paused warmup for domain ${domain.domain}: ${reason}`);
    return updated;
  }

  async resumeWarmup(domainId: number): Promise<SendingDomain | undefined> {
    const domain = await storage.getDomain(domainId);
    if (!domain || domain.warmupStatus !== "paused") return undefined;

    // When resuming, drop back 3 days as a safety measure
    const safeDay = Math.max(1, (domain.warmupDay || 1) - 3);
    const newLimit = this.getDailyLimitForDay(safeDay);

    const updated = await storage.updateDomain(domainId, {
      warmupStatus: "warming",
      warmupDay: safeDay,
      softDailyLimit: newLimit,
      hardDailyLimit: Math.floor(newLimit * 1.2),
    });

    console.log(`[WarmupScheduler] Resumed warmup for domain ${domain.domain} at day ${safeDay}`);
    return updated;
  }

  async advanceWarmupDay(domainId: number): Promise<SendingDomain | undefined> {
    const domain = await storage.getDomain(domainId);
    if (!domain || domain.warmupStatus !== "warming") return undefined;

    const currentDay = domain.warmupDay || 0;
    const newDay = currentDay + 1;
    const newLimit = this.getDailyLimitForDay(newDay);

    // Check if domain is becoming a bulk sender
    const isBulkSender = newLimit >= BULK_SENDER_THRESHOLD;
    if (isBulkSender) {
      // Verify engagement meets bulk sender requirements before advancing
      const metrics = await this.calculateDomainMetrics(domainId);
      if (metrics.openRate < ENGAGEMENT_THRESHOLDS.minOpenRateForBulk) {
        console.log(`[WarmupScheduler] Domain ${domain.domain} cannot advance to bulk sender status - open rate ${metrics.openRate.toFixed(2)}% below ${ENGAGEMENT_THRESHOLDS.minOpenRateForBulk}%`);
        return domain;
      }
    }

    let newStatus = "warming";
    if (newDay >= 60 && newLimit >= 35000) {
      newStatus = "ready";
    }

    const updateData: Partial<SendingDomain> = {
      warmupDay: newDay,
      warmupStatus: newStatus,
      softDailyLimit: newLimit,
      hardDailyLimit: Math.floor(newLimit * 1.2),
      sentToday: 0,
    };
    // Audit fix #1 (2026-05-13): stamp activation timestamp on the
    // warming→ready transition so promoteActiveDomainCaps can ramp
    // hard_daily_limit 2x/day for the next 14 days. Without this, the
    // domain exits warmup frozen at 35000 * 1.2 = 42000 (or whatever
    // last warming limit was) and never moves.
    // (domain.warmupStatus is narrowed to "warming" by the guard at top of
    // this function, so any newStatus="ready" is always a real transition.)
    if (newStatus === "ready") {
      updateData.warmupActivatedAt = new Date();
    }
    const updated = await storage.updateDomain(domainId, updateData);

    console.log(`[WarmupScheduler] Advanced domain ${domain.domain} to day ${newDay} (${this.getPhaseForDay(newDay)}), limit: ${newLimit}`);
    return updated;
  }

  async calculateDomainMetrics(domainId: number): Promise<WarmupMetrics> {
    const { db } = await import("../db");
    const { sql } = await import("drizzle-orm");

    // Attribution fix (2026-07-04): opened/clicked events are written with a
    // NULL sending_domain_id (only sent/delivered get it stamped at send), so
    // the old `WHERE sending_domain_id = domainId` filter counted ZERO opens
    // for EVERY domain — engagement_score was permanently starved. Resolve the
    // domain via the owning send_queue row (COALESCE keeps the direct stamp
    // authoritative for sent/delivered and only falls back to the queue row for
    // the NULL-stamped opens/clicks). LEFT JOIN so rows whose send_queue was
    // purged simply drop out instead of erroring.
    const result = await db.execute(sql`
      SELECT
        e.event_type,
        COUNT(*)::int as cnt
      FROM events e
      LEFT JOIN send_queue sq ON sq.id = e.send_queue_id
      WHERE COALESCE(e.sending_domain_id, sq.sending_domain_id) = ${domainId}
        AND e.timestamp >= NOW() - INTERVAL '7 days'
        -- Exclude bot opens/clicks from engagement metrics. Apple Mail
        -- Privacy Protection and Gmail/Yahoo image proxies prefetch every
        -- email which inflates open rates and corrupts engagement_score,
        -- causing warmup to over-throttle to lists that look "engaged".
        AND (
          e.event_type NOT IN ('opened', 'clicked')
          OR e.meta->>'isBot' IS NULL
          OR (e.meta->>'isBot')::text != 'true'
        )
      GROUP BY e.event_type
    `);

    const counts: Record<string, number> = {};
    for (const row of (result as any).rows || []) {
      counts[row.event_type] = row.cnt;
    }

    const sentCount = counts["sent"] || 0;
    const deliveredCount = counts["delivered"] || 0;
    const bounceCount = (counts["bounced"] || 0) + (counts["soft_bounced"] || 0);
    const complaintCount = counts["complained"] || 0;
    const openCount = counts["opened"] || 0;
    const clickCount = counts["clicked"] || 0;
    const replyCount = counts["replied"] || 0;
    const unsubscribeCount = counts["unsubscribed"] || 0;

    const total = sentCount || 1;
    const deliveredTotal = deliveredCount || 1;

    const bounceRate = (bounceCount / total) * 100;
    const complaintRate = (complaintCount / total) * 100;
    const openRate = (openCount / deliveredTotal) * 100;
    const clickRate = (clickCount / deliveredTotal) * 100;
    const replyRate = (replyCount / deliveredTotal) * 100;
    const unsubscribeRate = (unsubscribeCount / deliveredTotal) * 100;

    const engagementScore = Math.max(0, Math.min(100,
      50 +
      (openRate * 0.8) +
      (clickRate * 2) +
      (replyRate * 5) -
      (bounceRate * 5) -
      (complaintRate * 100) -
      (unsubscribeRate * 2)
    ));

    const domain = await storage.getDomain(domainId);
    const isBulkSender = (domain?.softDailyLimit || 0) >= BULK_SENDER_THRESHOLD;

    return { 
      bounceRate, 
      complaintRate, 
      openRate, 
      clickRate, 
      engagementScore,
      replyRate,
      unsubscribeRate,
      isBulkSender,
    };
  }

  async adjustLimitsBasedOnMetrics(domainId: number): Promise<{
    adjusted: boolean;
    action?: "pause" | "slowdown" | "speedup" | "hold" | "none";
    reason?: string;
    newLimit?: number;
  }> {
    const domain = await storage.getDomain(domainId);
    if (!domain || domain.warmupStatus !== "warming") {
      return { adjusted: false, action: "none" };
    }

    const metrics = await this.calculateDomainMetrics(domainId);

    // Critical: Pause for complaint rate (Google's 0.1% threshold)
    if (metrics.complaintRate >= BOUNCE_COMPLAINT_LIMITS.complaintRatePause) {
      await this.pauseWarmup(domainId, `Critical: Complaint rate ${metrics.complaintRate.toFixed(3)}% exceeds Google's 0.1% threshold`);
      return { 
        adjusted: true, 
        action: "pause", 
        reason: `Complaint rate ${metrics.complaintRate.toFixed(3)}% exceeds ${BOUNCE_COMPLAINT_LIMITS.complaintRatePause}% (Google 2026 limit)` 
      };
    }

    // Critical: Pause for high bounce rate
    if (metrics.bounceRate > BOUNCE_COMPLAINT_LIMITS.bounceRatePause) {
      await this.pauseWarmup(domainId, `High bounce rate: ${metrics.bounceRate.toFixed(2)}%`);
      return { 
        adjusted: true, 
        action: "pause", 
        reason: `Bounce rate ${metrics.bounceRate.toFixed(2)}% exceeds ${BOUNCE_COMPLAINT_LIMITS.bounceRatePause}%` 
      };
    }

    // Critical: Pause for very low engagement
    if (metrics.engagementScore < ENGAGEMENT_THRESHOLDS.pauseBelow) {
      await this.pauseWarmup(domainId, `Critical low engagement: ${metrics.engagementScore.toFixed(2)}`);
      return { 
        adjusted: true, 
        action: "pause", 
        reason: `Engagement score ${metrics.engagementScore.toFixed(2)} below ${ENGAGEMENT_THRESHOLDS.pauseBelow}` 
      };
    }

    // Bulk sender additional check - require higher open rates
    if (metrics.isBulkSender && metrics.openRate < ENGAGEMENT_THRESHOLDS.minOpenRateForBulk) {
      await this.pauseWarmup(domainId, `Bulk sender with low open rate: ${metrics.openRate.toFixed(2)}%`);
      return { 
        adjusted: true, 
        action: "pause", 
        reason: `Bulk sender requires ${ENGAGEMENT_THRESHOLDS.minOpenRateForBulk}% open rate, currently ${metrics.openRate.toFixed(2)}%` 
      };
    }

    const currentLimit = domain.softDailyLimit || 0;
    let newLimit = currentLimit;
    let action: "slowdown" | "speedup" | "hold" | "none" = "none";
    let reason = "";

    // Warning level: Slowdown
    if (
      metrics.bounceRate > BOUNCE_COMPLAINT_LIMITS.bounceRateSlowdown ||
      metrics.complaintRate > BOUNCE_COMPLAINT_LIMITS.complaintRateSlowdown ||
      metrics.engagementScore < ENGAGEMENT_THRESHOLDS.slowdownBelow
    ) {
      // Reduce by 30% and drop back 2 warmup days
      newLimit = Math.floor(currentLimit * 0.7);
      action = "slowdown";
      reason = `Reducing limit by 30% - bounce: ${metrics.bounceRate.toFixed(2)}%, complaint: ${metrics.complaintRate.toFixed(3)}%, engagement: ${metrics.engagementScore.toFixed(2)}`;
    } 
    // Excellent engagement: Can speed up (max 15% increase)
    else if (
      metrics.engagementScore > ENGAGEMENT_THRESHOLDS.speedupAbove && 
      metrics.bounceRate < 1 &&
      metrics.complaintRate < 0.02 &&
      metrics.openRate > 20
    ) {
      newLimit = Math.floor(currentLimit * 1.15);
      action = "speedup";
      reason = `Excellent metrics: engagement ${metrics.engagementScore.toFixed(2)}, open rate ${metrics.openRate.toFixed(2)}%`;
    }
    // Normal engagement: Hold steady
    else if (metrics.engagementScore >= ENGAGEMENT_THRESHOLDS.normalAbove) {
      action = "hold";
      reason = `Metrics healthy: engagement ${metrics.engagementScore.toFixed(2)}, maintaining current trajectory`;
    }

    if (action !== "none" && action !== "hold" && newLimit !== currentLimit) {
      const maxForDay = this.getDailyLimitForDay(domain.warmupDay || 1);
      // Cap at 120% of scheduled limit for day (reduced from previous)
      newLimit = Math.max(10, Math.min(newLimit, Math.floor(maxForDay * 1.2)));

      await storage.updateDomain(domainId, {
        softDailyLimit: newLimit,
        hardDailyLimit: Math.floor(newLimit * 1.2),
        engagementScore: metrics.engagementScore.toFixed(2),
      });

      console.log(`[WarmupScheduler] Adjusted limits for domain ${domain.domain}: ${action}, new limit: ${newLimit}`);
      return { adjusted: true, action, reason, newLimit };
    }

    // Always update engagement score
    await storage.updateDomain(domainId, {
      engagementScore: metrics.engagementScore.toFixed(2),
    });

    return { adjusted: false, action: action || "none", reason };
  }

  async runDailyAdvancement(): Promise<{
    advanced: number;
    paused: number;
    adjusted: number;
    errors: string[];
  }> {
    const domains = await storage.getDomains();
    const warmingDomains = domains.filter(d => d.warmupStatus === "warming");

    let advanced = 0;
    let paused = 0;
    let adjusted = 0;
    const errors: string[] = [];

    for (const domain of warmingDomains) {
      try {
        const adjustment = await this.adjustLimitsBasedOnMetrics(domain.id);
        
        if (adjustment.action === "pause") {
          paused++;
          continue;
        }

        if (adjustment.adjusted) {
          adjusted++;
        }

        const shouldAdvance = this.shouldAdvanceDay(domain);
        
        if (shouldAdvance) {
          await this.advanceWarmupDay(domain.id);
          advanced++;
        }

        await storage.updateDomain(domain.id, { sentToday: 0 });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        errors.push(`Domain ${domain.domain}: ${errorMsg}`);
        console.error(`[WarmupScheduler] Error processing domain ${domain.domain}:`, error);
      }
    }

    // Audit fix #1 (2026-05-13): also run post-warmup cap promotion in the
    // same daily tick. Domains in active/ready status that have not yet
    // hit the 7500 ceiling get a 2x bump to their hard_daily_limit, for
    // 14 days after activation. This closes the freeze-at-warmup-limit
    // bug that bit michigan/newjersey/pennsylvania777.
    try {
      const promo = await this.promoteActiveDomainCaps();
      console.log(`[WarmupScheduler] Daily cap promotion: ${promo.promoted} promoted, ${promo.atCeiling} at ceiling, ${promo.outOfWindow} past 14d window, ${promo.backfilled} backfilled`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`promoteActiveDomainCaps: ${msg}`);
      console.error(`[WarmupScheduler] promoteActiveDomainCaps failed:`, e);
    }

    // Audit fix (2026-07-04): refresh engagement_score for ACTIVE/READY
    // domains so routing-engine (penalizes score<50, boosts >=90) reads real
    // numbers instead of stale 0.00/100.00. Active domains never recomputed
    // before — runDailyAdvancement only iterated warming domains — so healthy
    // high-volume senders (pennsylvania/michigan/newjersey777) sat frozen at
    // 0.00 and were wrongly drained from the routing pool, shrinking capacity.
    // Gated OFF by default (set ENGAGEMENT_REFRESH_ACTIVE=true to enable): it
    // shifts routing weights, so per codebase convention it is an explicit
    // operator opt-in with zero behavior change until turned on.
    if (process.env.ENGAGEMENT_REFRESH_ACTIVE === "true") {
      try {
        const eng = await this.refreshActiveDomainEngagement();
        console.log(`[WarmupScheduler] Active engagement refresh: ${eng.refreshed} refreshed, ${eng.errors.length} errors`);
        errors.push(...eng.errors);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(`refreshActiveDomainEngagement: ${msg}`);
        console.error(`[WarmupScheduler] refreshActiveDomainEngagement failed:`, e);
      }
    }

    console.log(`[WarmupScheduler] Daily advancement: ${advanced} advanced, ${paused} paused, ${adjusted} adjusted, ${errors.length} errors`);
    return { advanced, paused, adjusted, errors };
  }

  /**
   * Audit fix (2026-07-04): recompute + persist engagement_score for
   * active/ready domains. Score column ONLY — never touches daily limits
   * (limit adjustment stays the warming-domain concern of
   * adjustLimitsBasedOnMetrics). Paired with the send_queue-join attribution
   * fix in calculateDomainMetrics; without that join every domain scores as if
   * it had zero opens. Invoked (gated) from runDailyAdvancement.
   */
  async refreshActiveDomainEngagement(): Promise<{ refreshed: number; errors: string[] }> {
    const domains = await storage.getDomains();
    const active = domains.filter(d => d.warmupStatus === "active" || d.warmupStatus === "ready");
    let refreshed = 0;
    const errors: string[] = [];
    for (const domain of active) {
      try {
        const metrics = await this.calculateDomainMetrics(domain.id);
        await storage.updateDomain(domain.id, { engagementScore: metrics.engagementScore.toFixed(2) });
        refreshed++;
      } catch (e) {
        errors.push(`${domain.domain}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { refreshed, errors };
  }

  /**
   * Audit fix #1 (2026-05-13): post-warmup cap auto-promotion.
   *
   * For each domain in `active` or `ready` status:
   *  - If `warmup_activated_at` is NULL, backfill to NOW() (gentle start)
   *  - If activation was within the last 14 days AND hard_daily_limit < 7500,
   *    multiply hard_daily_limit by 2 (capped at 7500). Soft limit follows
   *    at 0.83x of hard (inverse of the 1.2x buffer used in advanceWarmupDay)
   *    so soft stays below hard.
   *  - Skip quarantined/burned/paused domains entirely.
   *
   * Idempotent within a day: meant to be called by runDailyAdvancement once
   * per 24h. Calling more often is safe but accelerates ramp faster than
   * intended.
   */
  async promoteActiveDomainCaps(): Promise<{
    promoted: number;
    atCeiling: number;
    outOfWindow: number;
    backfilled: number;
  }> {
    const HARD_CEILING = 7500;
    const RAMP_WINDOW_DAYS = 14;
    const RAMP_MULTIPLIER = 2;

    const domains = await storage.getDomains();
    const eligible = domains.filter(d =>
      (d.warmupStatus === "active" || d.warmupStatus === "ready")
    );

    let promoted = 0;
    let atCeiling = 0;
    let outOfWindow = 0;
    let backfilled = 0;

    // Architect-review follow-up: persistent once-per-day guard. 20h, not
    // 24h, so a daily tick that drifts slightly later each day (e.g. cron
    // jitter) still fires every day. But comfortably wider than any
    // realistic single-day restart window.
    const MIN_REPROMOTE_GAP_MS = 20 * 60 * 60 * 1000;
    let skippedRecent = 0;

    for (const domain of eligible) {
      try {
        // Backfill activation timestamp if missing (legacy rows).
        let activatedAt = domain.warmupActivatedAt ? new Date(domain.warmupActivatedAt) : null;
        if (!activatedAt) {
          activatedAt = new Date();
          await storage.updateDomain(domain.id, { warmupActivatedAt: activatedAt });
          backfilled++;
        }

        const ageDays = (Date.now() - activatedAt.getTime()) / (1000 * 60 * 60 * 24);
        const currentHard = domain.hardDailyLimit ?? 0;

        if (currentHard >= HARD_CEILING) {
          atCeiling++;
          continue;
        }
        if (ageDays > RAMP_WINDOW_DAYS) {
          outOfWindow++;
          continue;
        }

        // Architect-review follow-up: skip if we already bumped within the
        // last 20h. Defends against double-bump on server restart inside a
        // single UTC day (the in-memory lastResetDate guard does not
        // persist).
        const lastBump = domain.lastCapPromotionAt ? new Date(domain.lastCapPromotionAt).getTime() : 0;
        if (Date.now() - lastBump < MIN_REPROMOTE_GAP_MS) {
          skippedRecent++;
          continue;
        }

        const newHard = Math.min(HARD_CEILING, Math.max(currentHard * RAMP_MULTIPLIER, currentHard + 100));
        const newSoft = Math.max(1, Math.floor(newHard / 1.2));

        await storage.updateDomain(domain.id, {
          hardDailyLimit: newHard,
          softDailyLimit: newSoft,
          lastCapPromotionAt: new Date(),
        });
        console.log(`[WarmupScheduler] Promoted ${domain.domain} hard_daily_limit: ${currentHard} → ${newHard} (day ${ageDays.toFixed(1)} of ${RAMP_WINDOW_DAYS})`);
        promoted++;
      } catch (e) {
        console.error(`[WarmupScheduler] Failed to promote ${domain.domain}:`, e);
      }
    }

    if (skippedRecent > 0) {
      console.log(`[WarmupScheduler] promoteActiveDomainCaps: skipped ${skippedRecent} domains (already bumped within 20h)`);
    }
    return { promoted, atCeiling, outOfWindow, backfilled };
  }

  private shouldAdvanceDay(domain: SendingDomain): boolean {
    if (!domain.warmupStartedAt) return true;

    const startDate = new Date(domain.warmupStartedAt);
    const today = new Date();
    
    startDate.setHours(0, 0, 0, 0);
    today.setHours(0, 0, 0, 0);

    const daysSinceStart = Math.floor((today.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
    const currentDay = domain.warmupDay || 0;
    
    if (daysSinceStart > currentDay + 2) {
      console.warn(`[WarmupScheduler] Domain ${domain.domain} missed ${daysSinceStart - currentDay} days (server downtime?) — advancing by 1 only to protect reputation`);
    }
    
    return daysSinceStart >= currentDay;
  }

  getCorrectWarmupDay(node: any): number {
    if (!node.warmupEnabled) return node.warmupDay || 1;
    
    const totalSent = node.warmupTotalSent || 0;
    return getWarmupStepFromTotalSent(totalSent);
  }

  async syncWarmupDays(): Promise<number> {
    const nodes = await storage.getNodes();
    let corrected = 0;

    for (const node of nodes) {
      if (!node.warmupEnabled) continue;
      
      const correctStep = this.getCorrectWarmupDay(node);
      const currentStep = node.warmupDay || 1;
      
      if (correctStep !== currentStep) {
        await storage.updateNode(node.id, { warmupDay: correctStep });
        console.log(`[WarmupScheduler] Corrected node ${node.name} warmup step: ${currentStep} → ${correctStep} (total sent: ${node.warmupTotalSent || 0})`);
        corrected++;
      }
    }

    return corrected;
  }

  async resetDailyCounts(): Promise<number> {
    const domains = await storage.getDomains();
    const nodes = await storage.getNodes();

    let resetCount = 0;

    for (const domain of domains) {
      if (domain.sentToday && domain.sentToday > 0) {
        await storage.updateDomain(domain.id, { sentToday: 0 });
        resetCount++;
      }
    }

    for (const node of nodes) {
      const updates: Record<string, any> = {};
      let needsUpdate = false;

      if ((node.sentToday && node.sentToday > 0) || (node.sentThisHour && node.sentThisHour > 0)) {
        updates.sentToday = 0;
        updates.sentThisHour = 0;
        needsUpdate = true;
      }

      if (node.warmupEnabled) {
        const correctStep = this.getCorrectWarmupDay(node);
        const currentStep = node.warmupDay || 1;
        if (correctStep !== currentStep) {
          updates.warmupDay = correctStep;
          needsUpdate = true;
          console.log(`[WarmupScheduler] Node ${node.name} warmup step synced: ${currentStep} → ${correctStep} (total sent: ${node.warmupTotalSent || 0}, limit: ${this.getDailyLimitForDay(correctStep)}/day)`);
        }
      }

      if (needsUpdate) {
        await storage.updateNode(node.id, updates);
        resetCount++;
      }
    }

    console.log(`[WarmupScheduler] Reset daily counts for ${resetCount} entities`);
    return resetCount;
  }

  async getWarmupStatus(): Promise<{
    warming: SendingDomain[];
    paused: SendingDomain[];
    ready: SendingDomain[];
    notStarted: SendingDomain[];
    schedule: WarmupScheduleEntry[];
    thresholds: typeof ENGAGEMENT_THRESHOLDS;
    limits: typeof BOUNCE_COMPLAINT_LIMITS;
    bulkSenderThreshold: number;
  }> {
    const domains = await storage.getDomains();

    return {
      warming: domains.filter(d => d.warmupStatus === "warming"),
      paused: domains.filter(d => d.warmupStatus === "paused"),
      ready: domains.filter(d => d.warmupStatus === "ready"),
      notStarted: domains.filter(d => d.warmupStatus === "not_started"),
      schedule: WARMUP_SCHEDULE,
      thresholds: ENGAGEMENT_THRESHOLDS,
      limits: BOUNCE_COMPLAINT_LIMITS,
      bulkSenderThreshold: BULK_SENDER_THRESHOLD,
    };
  }

  /**
   * Get recommendations for a domain based on current metrics
   */
  async getRecommendations(domainId: number): Promise<{
    status: "healthy" | "warning" | "critical";
    messages: string[];
    suggestedActions: string[];
  }> {
    const domain = await storage.getDomain(domainId);
    if (!domain) {
      return { status: "critical", messages: ["Domain not found"], suggestedActions: [] };
    }

    const metrics = await this.calculateDomainMetrics(domainId);
    const messages: string[] = [];
    const suggestedActions: string[] = [];
    let status: "healthy" | "warning" | "critical" = "healthy";

    // Check complaint rate
    if (metrics.complaintRate >= BOUNCE_COMPLAINT_LIMITS.complaintRatePause) {
      status = "critical";
      messages.push(`Complaint rate ${metrics.complaintRate.toFixed(3)}% exceeds Google's 0.1% threshold`);
      suggestedActions.push("Immediately review email content and targeting");
      suggestedActions.push("Ensure unsubscribe links are prominent");
      suggestedActions.push("Clean your email list");
    } else if (metrics.complaintRate >= BOUNCE_COMPLAINT_LIMITS.complaintRateSlowdown) {
      status = "warning";
      messages.push(`Complaint rate ${metrics.complaintRate.toFixed(3)}% approaching limit`);
    }

    // Check bounce rate
    if (metrics.bounceRate > BOUNCE_COMPLAINT_LIMITS.bounceRatePause) {
      status = "critical";
      messages.push(`Bounce rate ${metrics.bounceRate.toFixed(2)}% is too high`);
      suggestedActions.push("Validate email addresses before sending");
      suggestedActions.push("Remove invalid addresses from your list");
    } else if (metrics.bounceRate > BOUNCE_COMPLAINT_LIMITS.bounceRateSlowdown) {
      if (status !== "critical") status = "warning";
      messages.push(`Bounce rate ${metrics.bounceRate.toFixed(2)}% is elevated`);
    }

    // Check engagement
    if (metrics.openRate < ENGAGEMENT_THRESHOLDS.minOpenRate) {
      if (status !== "critical") status = "warning";
      messages.push(`Open rate ${metrics.openRate.toFixed(2)}% below minimum ${ENGAGEMENT_THRESHOLDS.minOpenRate}%`);
      suggestedActions.push("Improve subject lines");
      suggestedActions.push("Send at optimal times for your audience");
      suggestedActions.push("Segment your list for better targeting");
    }

    // Bulk sender warning
    if (metrics.isBulkSender) {
      messages.push("Domain is classified as Bulk Sender (>5,000 emails/day)");
      if (metrics.openRate < ENGAGEMENT_THRESHOLDS.minOpenRateForBulk) {
        if (status !== "critical") status = "warning";
        messages.push(`Bulk senders require ${ENGAGEMENT_THRESHOLDS.minOpenRateForBulk}% open rate`);
      }
    }

    if (status === "healthy") {
      messages.push("All metrics within healthy ranges");
    }

    return { status, messages, suggestedActions };
  }

  private static readonly SMTP_WEEKLY_TARGETS: Record<number, { maxPerDay: number; maxPerHour: number }> = {
    1: { maxPerDay: 200, maxPerHour: 30 },
    2: { maxPerDay: 400, maxPerHour: 60 },
    3: { maxPerDay: 800, maxPerHour: 120 },
    4: { maxPerDay: 1500, maxPerHour: 200 },
    5: { maxPerDay: 2500, maxPerHour: 350 },
    6: { maxPerDay: 3500, maxPerHour: 500 },
    7: { maxPerDay: 5000, maxPerHour: 700 },
    8: { maxPerDay: 7000, maxPerHour: 1000 },
  };

  private static readonly SMTP_WEEKLY_OPEN_RATE_GATE = 10;

  async enforceWeeklySmtpWarmup(): Promise<{ updated: number; details: string[] }> {
    const { pool } = await import("../db");
    const details: string[] = [];
    let updated = 0;

    const nodesRes = await pool.query(
      `SELECT n.id, n.name, n.max_per_day, n.max_per_hour, n.warmup_started_at, n.status,
              sd.id as domain_id, sd.domain
       FROM nodes n
       LEFT JOIN sending_domains sd ON sd.node_id = n.id
       WHERE n.type = 'smtp' AND n.warmup_enabled = true AND n.warmup_started_at IS NOT NULL
       ORDER BY n.id`
    );

    for (const node of nodesRes.rows) {
      const startDate = new Date(node.warmup_started_at);
      const now = new Date();
      const daysSinceStart = Math.floor((now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
      const currentWeek = Math.min(8, Math.max(1, Math.floor(daysSinceStart / 7) + 1));

      const target = WarmupScheduler.SMTP_WEEKLY_TARGETS[currentWeek] || WarmupScheduler.SMTP_WEEKLY_TARGETS[8];

      if (node.max_per_day >= target.maxPerDay) {
        details.push(`Node ${node.name}: Week ${currentWeek}, already at ${node.max_per_day}/day (target: ${target.maxPerDay})`);
        continue;
      }

      const metricsRes = await pool.query(
        `SELECT
           SUM(CASE WHEN event_type = 'sent' THEN 1 ELSE 0 END) as sent,
           SUM(CASE WHEN event_type = 'opened' THEN 1 ELSE 0 END) as opened,
           SUM(CASE WHEN event_type = 'bounced' THEN 1 ELSE 0 END) as bounced,
           SUM(CASE WHEN event_type = 'complained' THEN 1 ELSE 0 END) as complained
         FROM events
         WHERE node_id = $1 AND timestamp > NOW() - INTERVAL '7 days'`,
        [node.id]
      );

      const sent = parseInt(metricsRes.rows[0]?.sent || "0");
      const opened = parseInt(metricsRes.rows[0]?.opened || "0");
      const bounced = parseInt(metricsRes.rows[0]?.bounced || "0");
      const complained = parseInt(metricsRes.rows[0]?.complained || "0");
      const openRate = sent > 0 ? (opened / sent) * 100 : 0;
      const bounceRate = sent > 0 ? (bounced / sent) * 100 : 0;
      const complaintRate = sent > 0 ? (complained / sent) * 100 : 0;

      if (sent < 50) {
        details.push(`Node ${node.name}: Week ${currentWeek}, only ${sent} sent in 7 days — not enough data, holding at ${node.max_per_day}/day`);
        continue;
      }

      if (bounceRate > 5) {
        const newLimit = Math.max(50, Math.floor(node.max_per_day * 0.5));
        await pool.query(`UPDATE nodes SET max_per_day = $1, max_per_hour = $2 WHERE id = $3`, [newLimit, Math.ceil(newLimit / 7), node.id]);
        details.push(`Node ${node.name}: REDUCED to ${newLimit}/day — bounce rate ${bounceRate.toFixed(1)}% too high`);
        updated++;
        continue;
      }

      if (complaintRate > 0.1) {
        await pool.query(`UPDATE nodes SET status = 'paused' WHERE id = $1`, [node.id]);
        details.push(`Node ${node.name}: PAUSED — complaint rate ${complaintRate.toFixed(2)}% exceeds 0.1%`);
        updated++;
        continue;
      }

      if (openRate < WarmupScheduler.SMTP_WEEKLY_OPEN_RATE_GATE) {
        details.push(`Node ${node.name}: Week ${currentWeek}, open rate ${openRate.toFixed(1)}% below ${WarmupScheduler.SMTP_WEEKLY_OPEN_RATE_GATE}% gate — holding at ${node.max_per_day}/day`);
        continue;
      }

      await pool.query(
        `UPDATE nodes SET max_per_day = $1, max_per_hour = $2 WHERE id = $3`,
        [target.maxPerDay, target.maxPerHour, node.id]
      );
      details.push(`Node ${node.name}: Week ${currentWeek} — BUMPED to ${target.maxPerDay}/day (open rate: ${openRate.toFixed(1)}%, bounce: ${bounceRate.toFixed(1)}%)`);
      updated++;
    }

    console.log(`[WarmupScheduler] Weekly SMTP warmup enforcement: ${updated} nodes updated`);
    for (const d of details) console.log(`[WarmupScheduler]   ${d}`);
    return { updated, details };
  }

  private lastResetDate: string = "";

  start(intervalMs: number = 60 * 60 * 1000): void {
    if (this.isRunning) {
      console.log("[WarmupScheduler] Already running");
      return;
    }

    this.isRunning = true;
    this.lastResetDate = new Date().toISOString().split('T')[0];
    console.log(`[WarmupScheduler] Started with interval ${intervalMs}ms (2026-compliant schedule)`);

    setTimeout(async () => {
      try {
        console.log("[WarmupScheduler] Running startup warmup sync...");
        const corrected = await this.syncWarmupDays();
        if (corrected > 0) {
          console.log(`[WarmupScheduler] Startup: corrected ${corrected} node warmup days`);
        }
      } catch (error) {
        console.error("[WarmupScheduler] Startup sync error:", error);
      }
    }, 3000);

    this.intervalId = setInterval(async () => {
      try {
        const today = new Date().toISOString().split('T')[0];
        if (today !== this.lastResetDate) {
          console.log(`[WarmupScheduler] New day detected (${this.lastResetDate} → ${today}), running daily tasks...`);
          this.lastResetDate = today;
          await this.resetDailyCounts();
          await this.runDailyAdvancement();
          try {
            await this.enforceWeeklySmtpWarmup();
          } catch (wErr) {
            console.error("[WarmupScheduler] Weekly SMTP warmup enforcement error:", wErr);
          }
        }
      } catch (error) {
        console.error("[WarmupScheduler] Interval error:", error);
      }
    }, intervalMs);
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.isRunning = false;
    console.log("[WarmupScheduler] Stopped");
  }
}

export const warmupScheduler = new WarmupScheduler();
