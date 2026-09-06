interface RateLimitEntry {
  timestamps: number[];
}

/**
 * Bounded sliding-window rate limiter.
 *
 * Hard cap on key cardinality (default 10k) prevents memory DoS via spoofed
 * IP churn. When the cap is reached, the oldest-inserted key is evicted (Map
 * preserves insertion order, so .keys().next() yields the oldest).
 *
 * The cap is intentionally generous to absorb legitimate large traffic while
 * still rejecting unbounded growth. Eviction is O(1).
 */
export class SlidingWindowRateLimiter {
  private windows: Map<string, RateLimitEntry> = new Map();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor(maxRequests: number, windowMs: number, maxKeys: number = 10_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.cleanupTimer = setInterval(() => this.cleanup(), Math.max(windowMs, 60_000));
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  isAllowed(key: string): boolean {
    const now = Date.now();
    const entry = this.windows.get(key);
    if (!entry) {
      // Audit fix M14 (2026-05-21): when the cardinality cap is hit, REJECT new
      // keys instead of evicting an existing key. Evicting let an attacker who
      // churned spoofed IPs / keys faster than legit traffic continuously
      // recycle legit clients out of the map — resetting their counters and
      // effectively neutralizing the limiter under a flood. Rejecting new keys
      // when full preserves the rate-limit invariant for clients already known,
      // and the per-key cleanup() sweep frees slots as windows expire.
      // Regression: script/test-batch1-security-hardening.ts [RATE-LIMITER].
      if (this.windows.size >= this.maxKeys) {
        return false;
      }
      this.windows.set(key, { timestamps: [now] });
      return true;
    }
    const cutoff = now - this.windowMs;
    entry.timestamps = entry.timestamps.filter(t => t > cutoff);
    if (entry.timestamps.length >= this.maxRequests) {
      return false;
    }
    entry.timestamps.push(now);
    return true;
  }

  size(): number {
    return this.windows.size;
  }

  destroy(): void {
    clearInterval(this.cleanupTimer);
    this.windows.clear();
  }

  private cleanup(): void {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    for (const [key, entry] of this.windows) {
      entry.timestamps = entry.timestamps.filter(t => t > cutoff);
      if (entry.timestamps.length === 0) {
        this.windows.delete(key);
      }
    }
  }
}
