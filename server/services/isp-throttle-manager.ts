import { storage } from "../storage";

const ISP_DOMAINS: Record<string, string[]> = {
  gmail: ["gmail.com", "googlemail.com"],
  outlook: ["outlook.com", "hotmail.com", "live.com", "msn.com", "outlook.co.uk", "hotmail.co.uk", "live.co.uk", "outlook.de", "outlook.fr", "outlook.com.br", "hotmail.fr", "hotmail.de", "hotmail.it", "hotmail.es", "hotmail.com.br", "live.fr", "live.de", "live.it", "live.com.au"],
  yahoo: ["yahoo.com", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "yahoo.com.br", "ymail.com", "rocketmail.com", "yahoo.co.jp", "yahoo.com.au", "yahoo.es", "yahoo.it", "yahoo.co.in"],
  aol: ["aol.com", "aim.com", "aol.co.uk", "aol.de", "aol.fr"],
  icloud: ["icloud.com", "me.com", "mac.com"],
  proton: ["proton.me", "protonmail.com", "pm.me", "protonmail.ch"],
  comcast: ["comcast.net", "xfinity.com"],
  att: ["att.net", "sbcglobal.net", "bellsouth.net", "ameritech.net", "pacbell.net", "swbell.net", "nvbell.net"],
  verizon: ["verizon.net", "frontier.com"],
  mailru: ["mail.ru", "inbox.ru", "list.ru", "bk.ru"],
  yandex: ["yandex.ru", "yandex.com", "ya.ru", "yandex.ua", "yandex.kz"],
  gmx: ["gmx.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch"],
  zoho: ["zoho.com", "zohomail.com"],
};

/**
 * 2026-Compliant Per-IP ISP Rate Limits
 *
 * Updated for Nov 2025+ Gmail permanent 5xx rejections,
 * May 2025 Microsoft AI-based rejection, Yahoo domain-reputation emphasis.
 * Limits are PER-NODE (per sending IP) to avoid flagging.
 * Research sources: Google Postmaster, Microsoft SNDS, industry benchmarks.
 */
const DEFAULT_ISP_LIMITS: Record<string, IspRateConfig> = {
  gmail: {
    hourlyLimit: 80,
    dailyLimit: 1500,
    maxConcurrent: 4,
    burstCooldownMs: 3000,
    warmupMultiplier: 0.2,
  },
  outlook: {
    hourlyLimit: 40,
    dailyLimit: 800,
    maxConcurrent: 2,
    burstCooldownMs: 5000,
    warmupMultiplier: 0.15,
  },
  yahoo: {
    hourlyLimit: 40,
    dailyLimit: 400,
    maxConcurrent: 2,
    burstCooldownMs: 4000,
    warmupMultiplier: 0.15,
  },
  aol: {
    hourlyLimit: 50,
    dailyLimit: 600,
    maxConcurrent: 2,
    burstCooldownMs: 4000,
    warmupMultiplier: 0.15,
  },
  icloud: {
    hourlyLimit: 60,
    dailyLimit: 800,
    maxConcurrent: 3,
    burstCooldownMs: 3500,
    warmupMultiplier: 0.2,
  },
  proton: {
    hourlyLimit: 40,
    dailyLimit: 400,
    maxConcurrent: 2,
    burstCooldownMs: 4000,
    warmupMultiplier: 0.1,
  },
  comcast: {
    hourlyLimit: 30,
    dailyLimit: 400,
    maxConcurrent: 2,
    burstCooldownMs: 6000,
    warmupMultiplier: 0.1,
  },
  att: {
    hourlyLimit: 30,
    dailyLimit: 400,
    maxConcurrent: 2,
    burstCooldownMs: 6000,
    warmupMultiplier: 0.1,
  },
  verizon: {
    hourlyLimit: 40,
    dailyLimit: 500,
    maxConcurrent: 2,
    burstCooldownMs: 5000,
    warmupMultiplier: 0.15,
  },
  mailru: {
    hourlyLimit: 25,
    dailyLimit: 250,
    maxConcurrent: 2,
    burstCooldownMs: 7000,
    warmupMultiplier: 0.1,
  },
  yandex: {
    hourlyLimit: 25,
    dailyLimit: 250,
    maxConcurrent: 2,
    burstCooldownMs: 7000,
    warmupMultiplier: 0.1,
  },
  gmx: {
    hourlyLimit: 50,
    dailyLimit: 600,
    maxConcurrent: 3,
    burstCooldownMs: 3500,
    warmupMultiplier: 0.15,
  },
  zoho: {
    hourlyLimit: 50,
    dailyLimit: 500,
    maxConcurrent: 2,
    burstCooldownMs: 4000,
    warmupMultiplier: 0.15,
  },
  other: {
    hourlyLimit: 120,
    dailyLimit: 2500,
    maxConcurrent: 6,
    burstCooldownMs: 2000,
    warmupMultiplier: 0.3,
  },
};

export interface IspRateConfig {
  hourlyLimit: number;
  dailyLimit: number;
  maxConcurrent: number;
  burstCooldownMs: number;
  warmupMultiplier: number;
}

interface IspCounter {
  hourlyCount: number;
  dailyCount: number;
  hourlyResetAt: number;
  dailyResetAt: number;
  lastSendAt: number;
  throttleEvents: number;
  backoffUntil: number;
  consecutiveThrottles: number;
}

interface ThrottleEvent {
  timestamp: Date;
  isp: string;
  nodeId: number;
  errorCode: number | null;
  errorMessage: string;
  backoffMs: number;
}

const ispCounters: Map<string, IspCounter> = new Map();
const throttleLog: ThrottleEvent[] = [];
const MAX_THROTTLE_LOG = 500;

const activeConnections: Map<string, number> = new Map();

export class IspThrottleManager {

  acquireConnection(nodeId: number, recipientEmail: string): boolean {
    const isp = this.getIspForEmail(recipientEmail);
    const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
    const key = `${nodeId}:${isp}`;
    const current = activeConnections.get(key) || 0;
    if (current >= config.maxConcurrent) {
      console.log(`[ISP-Throttle] CONNECTION QUEUED — Node ${nodeId} → ${isp.toUpperCase()} at ${current}/${config.maxConcurrent} max sessions. Email ${recipientEmail} must wait.`);
      return false;
    }
    activeConnections.set(key, current + 1);
    console.log(`[ISP-Throttle] CONNECTION ACQUIRED — Node ${nodeId} → ${isp.toUpperCase()} now ${current + 1}/${config.maxConcurrent} active sessions.`);
    return true;
  }

  releaseConnection(nodeId: number, recipientEmail: string): void {
    const isp = this.getIspForEmail(recipientEmail);
    const key = `${nodeId}:${isp}`;
    const current = activeConnections.get(key) || 0;
    activeConnections.set(key, Math.max(0, current - 1));
    console.log(`[ISP-Throttle] CONNECTION RELEASED — Node ${nodeId} → ${isp.toUpperCase()} now ${Math.max(0, current - 1)}/${(DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other).maxConcurrent} active sessions.`);
  }

  getActiveConnections(nodeId?: number): Record<string, { active: number; max: number; nodeId: number; isp: string }> {
    const result: Record<string, { active: number; max: number; nodeId: number; isp: string }> = {};
    for (const [key, count] of Array.from(activeConnections.entries())) {
      const [nId, isp] = key.split(":");
      const nIdNum = parseInt(nId);
      if (nodeId !== undefined && nIdNum !== nodeId) continue;
      const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
      result[key] = { active: count, max: config.maxConcurrent, nodeId: nIdNum, isp };
    }
    return result;
  }

  getIspForEmail(email: string): string {
    const domain = email.split("@")[1]?.toLowerCase();
    if (!domain) return "other";

    for (const [isp, domains] of Object.entries(ISP_DOMAINS)) {
      if (domains.includes(domain)) return isp;
    }
    return "other";
  }

  private getCounterKey(nodeId: number, isp: string): string {
    return `${nodeId}:${isp}`;
  }

  private getOrCreateCounter(nodeId: number, isp: string): IspCounter {
    const key = this.getCounterKey(nodeId, isp);
    const now = Date.now();
    const hourStart = Math.floor(now / 3600000) * 3600000;
    const dayStart = new Date().setUTCHours(0, 0, 0, 0);

    let counter = ispCounters.get(key);
    if (!counter) {
      counter = {
        hourlyCount: 0,
        dailyCount: 0,
        hourlyResetAt: hourStart + 3600000,
        dailyResetAt: dayStart + 86400000,
        lastSendAt: 0,
        throttleEvents: 0,
        backoffUntil: 0,
        consecutiveThrottles: 0,
      };
      ispCounters.set(key, counter);
      return counter;
    }

    if (now >= counter.hourlyResetAt) {
      counter.hourlyCount = 0;
      counter.hourlyResetAt = hourStart + 3600000;
    }
    if (now >= counter.dailyResetAt) {
      counter.dailyCount = 0;
      counter.dailyResetAt = dayStart + 86400000;
      counter.throttleEvents = 0;
      counter.consecutiveThrottles = 0;
    }

    return counter;
  }

  private getProgressiveWarmupMultiplier(warmupDay: number, baseMultiplier: number): number {
    if (warmupDay <= 0) return 1.0;
    if (warmupDay <= 2) return baseMultiplier;
    if (warmupDay <= 4) return Math.min(1.0, baseMultiplier * 2.0);
    if (warmupDay <= 7) return Math.min(1.0, baseMultiplier * 3.0);
    if (warmupDay <= 14) return Math.min(1.0, baseMultiplier * 4.0);
    return 1.0;
  }

  canSendToIsp(nodeId: number, recipientEmail: string, isWarmup: boolean = false, warmupDay: number = 0): {
    allowed: boolean;
    reason?: string;
    waitMs?: number;
    isp: string;
  } {
    const isp = this.getIspForEmail(recipientEmail);
    const counter = this.getOrCreateCounter(nodeId, isp);
    const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
    const now = Date.now();

    if (now < counter.backoffUntil) {
      const waitMs = counter.backoffUntil - now;
      return {
        allowed: false,
        reason: `ISP ${isp} backoff active (${Math.ceil(waitMs / 1000)}s remaining after ${counter.consecutiveThrottles} throttle events)`,
        waitMs,
        isp,
      };
    }

    const progressiveMultiplier = isWarmup
      ? this.getProgressiveWarmupMultiplier(warmupDay, config.warmupMultiplier)
      : 1.0;
    const effectiveHourly = isWarmup
      ? Math.max(1, Math.floor(config.hourlyLimit * progressiveMultiplier))
      : config.hourlyLimit;
    const effectiveDaily = isWarmup
      ? Math.max(10, Math.floor(config.dailyLimit * progressiveMultiplier))
      : config.dailyLimit;

    if (counter.hourlyCount >= effectiveHourly) {
      return {
        allowed: false,
        reason: `ISP ${isp} hourly limit reached (${counter.hourlyCount}/${effectiveHourly})`,
        waitMs: counter.hourlyResetAt - now,
        isp,
      };
    }

    if (counter.dailyCount >= effectiveDaily) {
      return {
        allowed: false,
        reason: `ISP ${isp} daily limit reached (${counter.dailyCount}/${effectiveDaily})`,
        waitMs: counter.dailyResetAt - now,
        isp,
      };
    }

    const timeSinceLastSend = now - counter.lastSendAt;
    if (timeSinceLastSend < config.burstCooldownMs) {
      return {
        allowed: false,
        reason: `ISP ${isp} burst cooldown (${config.burstCooldownMs - timeSinceLastSend}ms remaining)`,
        waitMs: config.burstCooldownMs - timeSinceLastSend,
        isp,
      };
    }

    return { allowed: true, isp };
  }

  recordSend(nodeId: number, recipientEmail: string): void {
    const isp = this.getIspForEmail(recipientEmail);
    const counter = this.getOrCreateCounter(nodeId, isp);
    counter.hourlyCount++;
    counter.dailyCount++;
    counter.lastSendAt = Date.now();
    counter.consecutiveThrottles = 0;
  }

  recordThrottle(nodeId: number, recipientEmail: string, errorCode: number | null, errorMessage: string): number {
    const isp = this.getIspForEmail(recipientEmail);
    const counter = this.getOrCreateCounter(nodeId, isp);
    counter.throttleEvents++;
    counter.consecutiveThrottles++;

    const baseBackoff = 30000;
    const maxBackoff = 600000;
    const jitter = Math.random() * 5000;
    const backoffMs = Math.min(
      maxBackoff,
      baseBackoff * Math.pow(2, counter.consecutiveThrottles - 1) + jitter
    );

    counter.backoffUntil = Date.now() + backoffMs;

    const event: ThrottleEvent = {
      timestamp: new Date(),
      isp,
      nodeId,
      errorCode,
      errorMessage,
      backoffMs,
    };
    throttleLog.push(event);
    if (throttleLog.length > MAX_THROTTLE_LOG) {
      throttleLog.shift();
    }

    console.log(`[isp-throttle] ${isp} throttled on node ${nodeId}: backoff ${Math.ceil(backoffMs / 1000)}s (attempt #${counter.consecutiveThrottles}) - ${errorMessage}`);

    return backoffMs;
  }

  isThrottleError(errorMessage: string): boolean {
    const throttlePatterns = [
      /421.*rate/i,
      /421.*too many/i,
      /421.*try again/i,
      /421.*temporarily/i,
      /429/,
      /450.*rate/i,
      /451.*too many/i,
      /452.*too many/i,
      /454.*throttl/i,
      /too many connections/i,
      /too many messages/i,
      /rate limit/i,
      /sending rate/i,
      /please slow down/i,
      /try again later/i,
      /service unavailable/i,
      /connection.*refused/i,
    ];
    return throttlePatterns.some(p => p.test(errorMessage));
  }

  getIspStats(nodeId?: number): Record<string, {
    hourlyCount: number;
    dailyCount: number;
    hourlyLimit: number;
    dailyLimit: number;
    throttleEvents: number;
    inBackoff: boolean;
    backoffRemainingMs: number;
  }> {
    const stats: Record<string, any> = {};
    const now = Date.now();

    for (const [key, counter] of Array.from(ispCounters.entries())) {
      const [nId, isp] = key.split(":");
      if (nodeId && parseInt(nId) !== nodeId) continue;

      const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
      const statKey = nodeId ? isp : `node${nId}:${isp}`;
      stats[statKey] = {
        hourlyCount: now < counter.hourlyResetAt ? counter.hourlyCount : 0,
        dailyCount: now < counter.dailyResetAt ? counter.dailyCount : 0,
        hourlyLimit: config.hourlyLimit,
        dailyLimit: config.dailyLimit,
        throttleEvents: counter.throttleEvents,
        inBackoff: now < counter.backoffUntil,
        backoffRemainingMs: Math.max(0, counter.backoffUntil - now),
      };
    }

    return stats;
  }

  getThrottleLog(limit: number = 50): ThrottleEvent[] {
    return throttleLog.slice(-limit);
  }

  getIspBreakdown(emails: string[]): Record<string, number> {
    const breakdown: Record<string, number> = {};
    for (const email of emails) {
      const isp = this.getIspForEmail(email);
      breakdown[isp] = (breakdown[isp] || 0) + 1;
    }
    return breakdown;
  }

  resetCounters(): void {
    ispCounters.clear();
    console.log("[isp-throttle] All ISP counters reset");
  }
}

export const ispThrottleManager = new IspThrottleManager();
