/**
 * T-9.7 #8 + round-2 hardening (2026-05-07): worker-tick heartbeat registry.
 *
 * Each long-lived background worker calls `recordHeartbeat(name)` ONLY at
 * the END of a successful tick (after work succeeded — never on entry, never
 * in `finally`). This is what gives /api/health the property:
 *   "if a worker exists at all (registered via registerExpectedWorker) AND
 *    its last successful tick is older than threshold, the instance is
 *    degraded."
 *
 * The architect's round-1 review flagged three blind spots that this module
 * now closes:
 *   (a) "Worker never starts" — we maintain an `expectedWorkers` set that is
 *       seeded at startup. A worker that never beats once is treated as
 *       `never_seen` (stale) so health doesn't falsely report 200.
 *   (b) "On-entry heartbeats hide fast error loops" — workers must call
 *       recordHeartbeat from the success path only. (auto_sender, brain_worker,
 *       callback_outbox, event_inbox_processor were all updated to the
 *       success-side after-the-await placement.)
 *   (c) "False 503 from a single late tick under burst load" — staleness is
 *       gated by N consecutive stale samples (default 2) before /api/health
 *       escalates. A single late tick won't flap.
 *
 * Liveness contract per worker (ageMs threshold, tuned with bursty headroom):
 *   - auto_sender:           SEND_LOOP_INTERVAL_MS=5000  → stale > 60_000
 *   - brain_worker:          POLL_INTERVAL_MS=1500       → stale > 45_000
 *   - callback_outbox:       POLL_INTERVAL_MS=2000       → stale > 60_000
 *   - event_inbox_processor: POLL_INTERVAL_MS=2000       → stale > 60_000
 * Combined with REQUIRED_CONSECUTIVE_STALE=2 polls of /api/health (which is
 * scraped at most every ~10s by pm2/lb), real wedge takes ~70-80s to
 * surface — well below the SLO budget but well above bursty tick noise.
 */

const heartbeats = new Map<string, number>();
const expectedWorkers = new Set<string>();
const consecutiveStaleCount = new Map<string, number>();

const STALENESS_THRESHOLDS_MS: Record<string, number> = {
  auto_sender: 60_000,
  brain_worker: 45_000,
  callback_outbox: 60_000,
  event_inbox_processor: 60_000,
};

const REQUIRED_CONSECUTIVE_STALE = 2;

export function registerExpectedWorker(name: string): void {
  expectedWorkers.add(name);
  if (!consecutiveStaleCount.has(name)) consecutiveStaleCount.set(name, 0);
}

export function recordHeartbeat(name: string): void {
  heartbeats.set(name, Date.now());
  consecutiveStaleCount.set(name, 0);
  // Auto-register if a worker forgot to call registerExpectedWorker — at
  // least we'll track it from now on.
  expectedWorkers.add(name);
}

export interface HeartbeatStatus {
  lastTickAt: string | null;
  ageMs: number | null;
  stale: boolean;
  reason?: "never_seen" | "consecutive_stale" | null;
  consecutiveStale: number;
}

/**
 * Returns the full liveness map. Mutates `consecutiveStaleCount` as a side
 * effect — each call to `getHeartbeats` increments the counter for any
 * worker observed past its threshold, and resets it for any worker that
 * has beaten since the last call. Stale-state escalates only when the
 * counter reaches REQUIRED_CONSECUTIVE_STALE.
 *
 * Thread-safety: Node.js single-threaded event loop guarantees no
 * interleaved mutation of the Maps even though the function is sync.
 */
export function getHeartbeats(): Record<string, HeartbeatStatus> {
  const now = Date.now();
  const out: Record<string, HeartbeatStatus> = {};
  // Union of expected + ever-seen workers
  const allNames = new Set<string>([...expectedWorkers, ...heartbeats.keys()]);
  for (const name of allNames) {
    const ts = heartbeats.get(name);
    const threshold = STALENESS_THRESHOLDS_MS[name] ?? 60_000;
    if (ts == null) {
      // Registered-but-never-beat — count it stale immediately, no
      // consecutive-tick gating (a worker that never starts must be loud).
      out[name] = { lastTickAt: null, ageMs: null, stale: true, reason: "never_seen", consecutiveStale: 0 };
      continue;
    }
    const ageMs = now - ts;
    if (ageMs > threshold) {
      const next = (consecutiveStaleCount.get(name) ?? 0) + 1;
      consecutiveStaleCount.set(name, next);
      out[name] = {
        lastTickAt: new Date(ts).toISOString(),
        ageMs,
        stale: next >= REQUIRED_CONSECUTIVE_STALE,
        reason: next >= REQUIRED_CONSECUTIVE_STALE ? "consecutive_stale" : null,
        consecutiveStale: next,
      };
    } else {
      consecutiveStaleCount.set(name, 0);
      out[name] = {
        lastTickAt: new Date(ts).toISOString(),
        ageMs,
        stale: false,
        consecutiveStale: 0,
      };
    }
  }
  return out;
}

export function anyWorkerStale(): boolean {
  const beats = getHeartbeats();
  for (const k of Object.keys(beats)) if (beats[k].stale) return true;
  return false;
}

export function __resetForTests(): void {
  heartbeats.clear();
  expectedWorkers.clear();
  consecutiveStaleCount.clear();
}
