import type { Pool } from "pg";

/**
 * Resilient event writer (T-H8 → T-9.5 #2)
 *
 * Tracking-event INSERTs were previously wrapped in try/catch that simply
 * logged and dropped on failure. Under DB backpressure (pool exhaustion,
 * deadlock, replica lag, brief network blip) this silently lost open/click
 * data — the most valuable telemetry MailForge collects.
 *
 * T-9.5 upgrade: writes go DIRECTLY to event_inbox (a small, narrow,
 * well-indexed table) instead of the hot 100-million-row events table.
 * A background processor (server/services/event-inbox-processor.ts)
 * batches event_inbox rows into events. This makes the webhook → durable
 * write path crash-safe: if the VM dies between webhook 200 and the events
 * INSERT, the row still persists in event_inbox and is processed on next
 * boot. The in-memory retry queue is kept as a SECONDARY safety net for
 * the rare case event_inbox itself is unwritable (DB down).
 *
 * Backward-compatible signature: writeEvent(sql, params, context) still
 * works for legacy callers that build raw INSERT statements. New callers
 * should use writeEventInbox({...}) which is type-safe.
 */

export interface PendingEvent {
  sql: string;
  params: any[];
  attempt: number;
  enqueuedAt: number;
  context?: string;
}

export interface EventInboxRow {
  eventType: string;
  provider?: string | null;
  nodeId?: number | null;
  sendingDomainId?: number | null;
  contactId?: number | null;
  campaignId?: number | null;
  sendQueueId?: number | null;
  meta?: Record<string, unknown> | null;
}

const MAX_QUEUE = Number(process.env.EVENT_WRITER_MAX_QUEUE || 10000);
const MAX_ATTEMPTS = Number(process.env.EVENT_WRITER_MAX_ATTEMPTS || 5);
const DRAIN_INTERVAL_MS = 1000;

const queue: PendingEvent[] = [];
const stats = {
  enqueued: 0,
  inserted: 0,
  retried: 0,
  dropped: 0,
  permanentDropped: 0,
  inboxInserted: 0,
  inboxFallback: 0,
  lastDropReason: "" as string,
  lastErrorAt: 0,
  lastError: "",
  lastPermanentDropAt: 0,
  lastPermanentDropContext: null as string | null,
};

let drainTimer: NodeJS.Timeout | null = null;
let pool: Pool | null = null;
let isDraining = false;
let stopRequested = false;

export function initEventWriter(p: Pool): void {
  pool = p;
  stopRequested = false;
  if (drainTimer) return;
  drainTimer = setInterval(drain, DRAIN_INTERVAL_MS);
  if (typeof drainTimer.unref === "function") drainTimer.unref();
}

/**
 * T-9.5 #2: durable typed insert. Writes the event row to event_inbox
 * synchronously (~1ms). The background processor then batches event_inbox
 * → events. If event_inbox itself fails, falls back to legacy in-memory
 * retry queue.
 *
 * Returns true if durably persisted (in event_inbox or events table).
 */
export async function writeEventInbox(row: EventInboxRow): Promise<boolean> {
  if (!pool) {
    console.warn("[event-writer] writeEventInbox called before init() — dropping");
    stats.dropped++;
    stats.lastDropReason = "writer_not_initialized";
    return false;
  }
  try {
    await pool.query(
      `INSERT INTO event_inbox
        (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        row.eventType,
        row.provider ?? null,
        row.nodeId ?? null,
        row.sendingDomainId ?? null,
        row.contactId ?? null,
        row.campaignId ?? null,
        row.sendQueueId ?? null,
        JSON.stringify(row.meta ?? {}),
      ],
    );
    stats.inboxInserted++;
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stats.lastError = msg;
    stats.lastErrorAt = Date.now();
    stats.inboxFallback++;
    // Fall back to legacy direct-insert path so we don't lose this event.
    // The legacy path goes through writeEvent → in-memory retry queue.
    const fallbackSql = `INSERT INTO events
      (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, meta, timestamp)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())`;
    return writeEvent(fallbackSql, [
      row.eventType,
      row.provider ?? null,
      row.nodeId ?? null,
      row.sendingDomainId ?? null,
      row.contactId ?? null,
      row.campaignId ?? null,
      row.sendQueueId ?? null,
      JSON.stringify(row.meta ?? {}),
    ], `inbox_fallback:${row.eventType}`);
  }
}

/**
 * Insert an event with automatic retry on failure. Returns true if the
 * event was inserted synchronously, false if it was queued for retry, and
 * never throws. Legacy raw-SQL signature kept for backward-compat.
 */
export async function writeEvent(
  sql: string,
  params: any[],
  context?: string
): Promise<boolean> {
  if (!pool) {
    console.warn("[event-writer] called before init() — dropping event");
    stats.dropped++;
    stats.lastDropReason = "writer_not_initialized";
    return false;
  }
  try {
    await pool.query(sql, params);
    stats.inserted++;
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stats.lastError = msg;
    stats.lastErrorAt = Date.now();

    // Permanent errors: do not retry (FK violation, bad SQL, etc.).
    // Audit fix #9 (Qwen3-Max 2026-05-13): the previous handler logged a
    // single console.warn per drop and bumped stats.dropped. That single
    // counter is shared with `queue_full` drops, so a flood of FK violations
    // (e.g. stale send_queue_id from a parent purge race) would be invisible
    // separately from a backpressure-induced drop. We now split the counter
    // and emit an ERROR-level structured log so /api/health surfaces it.
    if (/violates|syntax error|does not exist|invalid input/i.test(msg)) {
      stats.dropped++;
      stats.permanentDropped++;
      stats.lastDropReason = "permanent_error";
      stats.lastPermanentDropAt = Date.now();
      stats.lastPermanentDropContext = context || null;
      console.error(`[event-writer] PERMANENT_DROP ctx=${context} err=${msg} sql=${sql.slice(0, 120)}…`);
      return false;
    }

    // Transient: enqueue for retry
    if (queue.length >= MAX_QUEUE) {
      console.warn(`[event-writer] queue full (${MAX_QUEUE}) — dropping event ctx=${context}`);
      stats.dropped++;
      stats.lastDropReason = "queue_full";
      return false;
    }
    queue.push({ sql, params, attempt: 1, enqueuedAt: Date.now(), context });
    stats.enqueued++;
    return false;
  }
}

async function drain(): Promise<void> {
  if (!pool || queue.length === 0) return;
  if (isDraining) return;
  isDraining = true;
  try {
    await drainImpl();
  } finally {
    isDraining = false;
  }
}

async function drainImpl(): Promise<void> {
  if (!pool || queue.length === 0) return;
  const now = Date.now();
  const eligibleIdx: number[] = [];
  for (let i = 0; i < queue.length && eligibleIdx.length < 100; i++) {
    if (queue[i].enqueuedAt <= now) eligibleIdx.push(i);
  }
  if (eligibleIdx.length === 0) return;

  const batch: PendingEvent[] = [];
  for (let i = eligibleIdx.length - 1; i >= 0; i--) {
    const [item] = queue.splice(eligibleIdx[i], 1);
    batch.push(item);
  }

  for (const ev of batch) {
    try {
      await pool.query(ev.sql, ev.params);
      stats.inserted++;
    } catch (err) {
      ev.attempt++;
      stats.retried++;
      if (ev.attempt > MAX_ATTEMPTS) {
        stats.dropped++;
        stats.lastDropReason = "max_attempts_exceeded";
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[event-writer] dropped after ${MAX_ATTEMPTS} attempts ctx=${ev.context} err=${msg}`);
        continue;
      }
      const backoffMs = Math.min(30_000, 500 * Math.pow(2, ev.attempt - 1));
      ev.enqueuedAt = Date.now() + backoffMs;
      if (queue.length < MAX_QUEUE) {
        queue.push(ev);
      } else {
        stats.dropped++;
        stats.lastDropReason = "queue_full_on_retry";
      }
    }
  }
}

/**
 * T-9.5 #3: graceful drain on SIGTERM. Stops the periodic timer, then
 * synchronously drains the in-memory queue (best-effort flush so events
 * already accepted don't die in memory). Caller should give us up to 10s.
 *
 * Returns the number of events still queued AFTER the flush attempt
 * (zero = clean drain, non-zero = some events were force-dropped).
 */
export async function stopAndDrain(maxWaitMs = 10_000): Promise<number> {
  stopRequested = true;
  if (drainTimer) {
    clearInterval(drainTimer);
    drainTimer = null;
  }
  const deadline = Date.now() + maxWaitMs;
  // Repeatedly drain until empty or timeout
  while (queue.length > 0 && Date.now() < deadline) {
    if (!isDraining) {
      // Force-process all queued items (ignore backoff) by setting their
      // enqueuedAt to 0 so they're all eligible.
      for (const ev of queue) ev.enqueuedAt = 0;
      try {
        await drainImpl();
      } catch {
        // never throw from shutdown
      }
    } else {
      await new Promise(r => setTimeout(r, 50));
    }
  }
  return queue.length;
}

export function getEventWriterStats() {
  return { ...stats, queueDepth: queue.length, maxQueue: MAX_QUEUE, stopRequested };
}

export function __resetForTests(): void {
  queue.length = 0;
  stats.enqueued = 0;
  stats.inserted = 0;
  stats.retried = 0;
  stats.dropped = 0;
  stats.inboxInserted = 0;
  stats.inboxFallback = 0;
  stats.lastDropReason = "";
  stats.lastError = "";
  stats.lastErrorAt = 0;
  stopRequested = false;
  if (drainTimer) {
    clearInterval(drainTimer);
    drainTimer = null;
  }
  isDraining = false;
}
