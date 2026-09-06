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
    hourlyLimit: 150,
    dailyLimit: 2500,
    maxConcurrent: 4,
    burstCooldownMs: 3000,
    warmupMultiplier: 0.25,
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
  // G10 (2026-05-08): timestamp of the FIRST send for this (node,isp) pair.
  // 0 = unset (legacy pair hydrated from DB, OR brand-new counter never sent).
  // Set on the very first recordSend() when both firstSendAt AND lastSendAt are 0.
  // Legacy warm pairs (firstSendAt=0 BUT lastSendAt>0 from importState) are
  // intentionally never updated — ramp gate skips them entirely.
  firstSendAt: number;
}

// =============================================
// G10 — Per-IP-per-ISP cold ramp
// =============================================
// First send from a new (nodeId, isp) pair caps at G10_RAMP_BASE_LIMIT/day,
// doubling each calendar day for G10_RAMP_DAYS (default 7) days, then
// reverts to the normal config.dailyLimit. Mitigates the "hammer cold IPs"
// failure mode that triggers ISP-level throttles + reputation hits.
//
// Rollout pattern matches G9 / brain-payload-consistency / queue-expiry-sweeper:
//   OVH_G10_ISP_RAMP_ENABLED=false (default — feature off entirely)
//   OVH_G10_ISP_RAMP_DRY_RUN=true  (default when enabled — log "WOULD BLOCK", pass)
//   OVH_G10_ISP_RAMP_BASE_LIMIT=50 (day-0 cap; day-N cap = 50 * 2^N)
//   OVH_G10_ISP_RAMP_DAYS=7        (ramp window in days)
//
// Soft preference: when DRY_RUN=true the ramp NEVER blocks — only logs.
// Backward-compat: ramp only applies when counter.firstSendAt > 0. Legacy
// pairs hydrated from DB keep firstSendAt=0 forever (until counter expires
// from cleanupStaleCounters), so they bypass the ramp entirely.
const G10_RAMP_ENABLED = process.env.OVH_G10_ISP_RAMP_ENABLED === "true";
const G10_RAMP_DRY_RUN = process.env.OVH_G10_ISP_RAMP_DRY_RUN !== "false";
const G10_RAMP_BASE_LIMIT = parseInt(process.env.OVH_G10_ISP_RAMP_BASE_LIMIT || "50", 10);
const G10_RAMP_DAYS = parseInt(process.env.OVH_G10_ISP_RAMP_DAYS || "7", 10);
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const configuredApiProviderMultiplier = Number.parseFloat(
  process.env.ISP_API_PROVIDER_MULTIPLIER || "5"
);
const API_PROVIDER_MULTIPLIER = Number.isFinite(configuredApiProviderMultiplier)
  ? Math.min(20, Math.max(1, configuredApiProviderMultiplier))
  : 5;
const configuredApiProviderBurstCooldownMs = Number.parseInt(
  process.env.ISP_API_PROVIDER_BURST_COOLDOWN_MS || "",
  10
);
const configuredApiProviderMaxConcurrent = Number.parseInt(
  process.env.ISP_API_PROVIDER_MAX_CONCURRENT || "",
  10
);

// G10 (architect round 1 fix): rate-limited gate-hit logging.
// Emit at most one g10_isp_ramp_gate log per (node, isp, day) per 60s, with
// an aggregated `suppressedSinceLast` count showing how many additional
// blocks happened in the window. Memory bounded by (nodes × ISPs) ≈ few hundred.
const RAMP_LOG_INTERVAL_MS = 60 * 1000;
const _rampLogState = new Map<string, { lastLogAt: number; suppressed: number }>();
function maybeLogRampGate(nodeId: number, isp: string, daysElapsed: number, rampCap: number, dailyCount: number): void {
  const now = Date.now();
  const key = `${nodeId}:${isp}:${daysElapsed}`;
  const prev = _rampLogState.get(key);
  if (prev && (now - prev.lastLogAt) < RAMP_LOG_INTERVAL_MS) {
    prev.suppressed++;
    return;
  }
  console.log(JSON.stringify({
    event: "g10_isp_ramp_gate",
    nodeId, isp, daysElapsed, rampCap, dailyCount,
    dryRun: G10_RAMP_DRY_RUN,
    action: G10_RAMP_DRY_RUN ? "would_block" : "blocked",
    suppressedSinceLast: prev?.suppressed ?? 0,
  }));
  _rampLogState.set(key, { lastLogAt: now, suppressed: 0 });
  // Bound memory: clear entries older than 24h (ramp window covers ~7 days
  // but per-day key includes daysElapsed so stale day-N entries are dead).
  if (_rampLogState.size > 1000) {
    const cutoff = now - 24 * 3600 * 1000;
    for (const [k, v] of _rampLogState.entries()) {
      if (v.lastLogAt < cutoff) _rampLogState.delete(k);
    }
  }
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

  acquireConnection(nodeId: number, recipientEmail: string, nodeType?: string): boolean {
    const isp = this.getIspForEmail(recipientEmail);
    const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
    const isApiProvider = nodeType === "ses" || nodeType === "mailgun" || nodeType === "sendgrid";
    const effectiveMaxConcurrent = isApiProvider && Number.isFinite(configuredApiProviderMaxConcurrent)
      ? Math.min(100, Math.max(1, configuredApiProviderMaxConcurrent))
      : config.maxConcurrent;
    const key = `${nodeId}:${isp}`;
    const current = activeConnections.get(key) || 0;
    if (current >= effectiveMaxConcurrent) {
      console.log(`[ISP-Throttle] CONNECTION QUEUED — Node ${nodeId} → ${isp.toUpperCase()} at ${current}/${effectiveMaxConcurrent} max sessions. Email ${recipientEmail} must wait.`);
      return false;
    }
    activeConnections.set(key, current + 1);
    console.log(`[ISP-Throttle] CONNECTION ACQUIRED — Node ${nodeId} → ${isp.toUpperCase()} now ${current + 1}/${effectiveMaxConcurrent} active sessions.`);
    return true;
  }

  releaseConnection(nodeId: number, recipientEmail: string, nodeType?: string): void {
    const isp = this.getIspForEmail(recipientEmail);
    const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
    const isApiProvider = nodeType === "ses" || nodeType === "mailgun" || nodeType === "sendgrid";
    const effectiveMaxConcurrent = isApiProvider && Number.isFinite(configuredApiProviderMaxConcurrent)
      ? Math.min(100, Math.max(1, configuredApiProviderMaxConcurrent))
      : config.maxConcurrent;
    const key = `${nodeId}:${isp}`;
    const current = activeConnections.get(key) || 0;
    activeConnections.set(key, Math.max(0, current - 1));
    console.log(`[ISP-Throttle] CONNECTION RELEASED — Node ${nodeId} → ${isp.toUpperCase()} now ${Math.max(0, current - 1)}/${effectiveMaxConcurrent} active sessions.`);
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
        firstSendAt: 0,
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

  canSendToIsp(nodeId: number, recipientEmail: string, isWarmup: boolean = false, warmupDay: number = 0, nodeType?: string): {
    allowed: boolean;
    reason?: string;
    waitMs?: number;
    isp: string;
  } {
    const isp = this.getIspForEmail(recipientEmail);
    const counter = this.getOrCreateCounter(nodeId, isp);
    const config = DEFAULT_ISP_LIMITS[isp] || DEFAULT_ISP_LIMITS.other;
    const now = Date.now();

    const isApiProvider = nodeType === "ses" || nodeType === "mailgun" || nodeType === "sendgrid";
    const apiMultiplier = isApiProvider ? API_PROVIDER_MULTIPLIER : 1.0;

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
      ? Math.max(1, Math.floor(config.hourlyLimit * progressiveMultiplier * apiMultiplier))
      : Math.floor(config.hourlyLimit * apiMultiplier);
    const effectiveDaily = isWarmup
      ? Math.max(10, Math.floor(config.dailyLimit * progressiveMultiplier * apiMultiplier))
      : Math.floor(config.dailyLimit * apiMultiplier);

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

    // G10: per-(node,isp) cold ramp gate. Stricter than the normal daily
    // cap above for the first G10_RAMP_DAYS days. Only applies to pairs
    // with firstSendAt > 0 (set on the very first recordSend for a brand-
    // new in-memory counter where lastSendAt was also 0). Legacy warm pairs
    // hydrated from DB keep firstSendAt=0 → bypass.
    if (G10_RAMP_ENABLED && counter.firstSendAt > 0) {
      const daysElapsed = Math.floor((now - counter.firstSendAt) / ONE_DAY_MS);
      if (daysElapsed < G10_RAMP_DAYS) {
        const baseRamp = G10_RAMP_BASE_LIMIT * Math.pow(2, daysElapsed);
        const rampCap = Math.min(baseRamp, effectiveDaily);
        if (counter.dailyCount >= rampCap) {
          const reason = `G10 cold-ramp: ${isp}@node${nodeId} day ${daysElapsed}/${G10_RAMP_DAYS} cap ${rampCap}/day (sent ${counter.dailyCount})`;
          // G10 (architect round 1 fix): rate-limit gate-hit logs to one per
          // (node, isp, day) per RAMP_LOG_INTERVAL_MS. Without this, an
          // enabled-dry-run rollout on a high-traffic Gmail-heavy node
          // produces one log line per blocked send attempt — easily 10k+/min.
          // The interval still gives ~1/min/(node,isp) granularity for the
          // measurement window without flooding pm2 logs.
          maybeLogRampGate(nodeId, isp, daysElapsed, rampCap, counter.dailyCount);
          if (!G10_RAMP_DRY_RUN) {
            return {
              allowed: false,
              reason,
              waitMs: counter.dailyResetAt - now,
              isp,
            };
          }
          // dry-run: fall through to the burst-cooldown check below
        }
      }
    }

    const timeSinceLastSend = now - counter.lastSendAt;
    const effectiveBurstCooldown = isApiProvider
      ? (Number.isFinite(configuredApiProviderBurstCooldownMs)
          ? Math.min(5000, Math.max(0, configuredApiProviderBurstCooldownMs))
          : Math.floor(config.burstCooldownMs / 3))
      : config.burstCooldownMs;
    if (timeSinceLastSend < effectiveBurstCooldown) {
      return {
        allowed: false,
        reason: `ISP ${isp} burst cooldown (${effectiveBurstCooldown - timeSinceLastSend}ms remaining)`,
        waitMs: effectiveBurstCooldown - timeSinceLastSend,
        isp,
      };
    }

    return { allowed: true, isp };
  }

  recordSend(nodeId: number, recipientEmail: string): void {
    const isp = this.getIspForEmail(recipientEmail);
    const counter = this.getOrCreateCounter(nodeId, isp);
    // G10: stamp firstSendAt ONLY when this is the very first send for a
    // brand-new in-memory counter (both firstSendAt AND lastSendAt are 0).
    // Counters hydrated from DB with lastSendAt > 0 are legacy warm pairs;
    // intentionally leave firstSendAt at 0 so the ramp gate skips them.
    if (counter.firstSendAt === 0 && counter.lastSendAt === 0) {
      counter.firstSendAt = Date.now();
      console.log(JSON.stringify({
        event: "g10_isp_pair_first_send",
        nodeId, isp, firstSendAt: counter.firstSendAt,
      }));
    }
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

  cleanupStaleCounters(): void {
    const now = Date.now();
    let cleaned = 0;
    for (const [key, counter] of Array.from(ispCounters.entries())) {
      const staleThreshold = 2 * 60 * 60 * 1000;
      const isStaleByCounters =
        now - counter.lastSendAt > staleThreshold &&
        counter.hourlyCount === 0 &&
        counter.dailyCount === 0 &&
        now >= counter.backoffUntil;
      if (!isStaleByCounters) continue;
      // G10 (architect round 1 fix): NEVER delete a counter that carries ramp
      // or legacy-warm identity. Cardinality is bounded by (active nodes ×
      // ISPs) ≈ a few hundred at most — memory cost is trivial. Dropping
      // these caused the same re-cold-ramping bug as the importState skip:
      // a pair idle for >2h, on next send, would have lost firstSendAt and
      // re-stamp it now → wrongly enters day-0 ramp despite weeks of history.
      const isRampInProgress =
        counter.firstSendAt > 0 &&
        (now - counter.firstSendAt) < (G10_RAMP_DAYS * ONE_DAY_MS);
      const isLegacyWarm = counter.firstSendAt === 0 && counter.lastSendAt > 0;
      if (isRampInProgress || isLegacyWarm) continue;
      ispCounters.delete(key);
      cleaned++;
    }
    if (cleaned > 0) {
      console.log(`[isp-throttle] Cleaned ${cleaned} stale counters, ${ispCounters.size} remaining`);
    }
  }

  resetCounters(): void {
    ispCounters.clear();
    console.log("[isp-throttle] All ISP counters reset");
  }

  exportState(): Array<{
    nodeIsp: string; hourlyCount: number; dailyCount: number;
    hourlyResetAt: number; dailyResetAt: number; lastSendAt: number;
    throttleEvents: number; backoffUntil: number; consecutiveThrottles: number;
    firstSendAt: number;
  }> {
    const states: Array<any> = [];
    for (const [key, counter] of ispCounters.entries()) {
      states.push({
        nodeIsp: key,
        hourlyCount: counter.hourlyCount,
        dailyCount: counter.dailyCount,
        hourlyResetAt: counter.hourlyResetAt,
        dailyResetAt: counter.dailyResetAt,
        lastSendAt: counter.lastSendAt,
        throttleEvents: counter.throttleEvents,
        backoffUntil: counter.backoffUntil,
        consecutiveThrottles: counter.consecutiveThrottles,
        firstSendAt: counter.firstSendAt,
      });
    }
    return states;
  }

  importState(states: Array<{
    nodeIsp: string; hourlyCount: number; dailyCount: number;
    hourlyResetAt: number; dailyResetAt: number; lastSendAt: number;
    throttleEvents: number; backoffUntil: number; consecutiveThrottles: number;
    firstSendAt?: number;
  }>): void {
    const now = Date.now();
    let restored = 0;
    for (const s of states) {
      // G10 (architect round 1 fix): NEVER skip a row that carries ramp or
      // legacy-warm identity, even if hourly/daily/backoff windows are stale.
      // hasIdentity preserves both:
      //   (a) ramp-in-progress pairs: firstSendAt > 0 — recreating them as
      //       brand-new would lose ramp day-progress and re-stamp firstSendAt
      //       on next send (wrong: ramp restarts at day 0).
      //   (b) legacy warm pairs: firstSendAt = 0 AND lastSendAt > 0 — the
      //       sentinel that tells canSendToIsp/recordSend to skip the ramp.
      //       Dropping these and re-creating with both fields = 0 means next
      //       recordSend stamps firstSendAt = NOW → wrongly enters cold ramp.
      // Counters/backoff still respect their reset timestamps via the
      // ternaries below; we just keep the *identity* fields intact.
      const hasIdentity = (s.firstSendAt ?? 0) > 0 || s.lastSendAt > 0;
      if (!hasIdentity && s.hourlyResetAt < now && s.dailyResetAt < now && s.backoffUntil < now) continue;
      ispCounters.set(s.nodeIsp, {
        hourlyCount: s.hourlyResetAt > now ? s.hourlyCount : 0,
        dailyCount: s.dailyResetAt > now ? s.dailyCount : 0,
        hourlyResetAt: s.hourlyResetAt,
        dailyResetAt: s.dailyResetAt,
        lastSendAt: s.lastSendAt,
        throttleEvents: s.throttleEvents,
        backoffUntil: s.backoffUntil,
        consecutiveThrottles: s.backoffUntil > now ? s.consecutiveThrottles : 0,
        // G10: if hydrating an old DB row that pre-dates the column, default
        // to 0 (legacy warm pair, ramp skipped). New rows persist the value.
        firstSendAt: s.firstSendAt ?? 0,
      });
      restored++;
    }
    console.log(`[isp-throttle] Restored ${restored} counter states from database (${states.length - restored} expired/skipped)`);
  }
}

export const ispThrottleManager = new IspThrottleManager();

setInterval(() => {
  ispThrottleManager.cleanupStaleCounters();
}, 10 * 60 * 1000);
