import { createLogger } from "../utils/structured-logger";

const log = createLogger("trace-corridor");

export type TraceState = "queued" | "processing" | "content_scored" | "sent" | "delivered" | "bounced" | "failed" | "deferred" | "opened" | "clicked";

export interface TraceTransition {
  timestamp: string;
  state: TraceState;
  nodeId?: number;
  provider?: string;
  durationMs?: number;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface TraceRecord {
  correlationId: string;
  queueItemId?: number;
  campaignId?: number;
  currentState: TraceState;
  transitions: TraceTransition[];
  createdAt: string;
  updatedAt: string;
  totalDurationMs?: number;
  callbackUrl?: string;
  callbackFired?: boolean;
}

const TRACE_RETENTION_MS = 48 * 60 * 60 * 1000;
const MAX_TRACES = 100000;
const TERMINAL_STATES = new Set<TraceState>(["sent", "delivered", "bounced", "failed"] as TraceState[]);
const CALLBACK_STATES = new Set<TraceState>(["sent", "delivered", "bounced", "failed"] as TraceState[]);

const traceStore = new Map<string, TraceRecord>();

let cleanupInterval: ReturnType<typeof setInterval> | null = null;

function startCleanup(): void {
  if (cleanupInterval) return;
  cleanupInterval = setInterval(() => {
    const cutoff = Date.now() - TRACE_RETENTION_MS;
    let purged = 0;
    for (const [id, trace] of Array.from(traceStore.entries())) {
      if (new Date(trace.updatedAt).getTime() < cutoff) {
        traceStore.delete(id);
        purged++;
      }
    }
    if (purged > 0) {
      log.debug("cleanup_complete", { purged, remaining: traceStore.size });
    }
  }, 10 * 60 * 1000);
}

export const traceCorridor = {
  init(): void {
    startCleanup();
    log.info("initialized", { retentionMs: TRACE_RETENTION_MS, maxTraces: MAX_TRACES });
  },

  recordTransition(
    correlationId: string,
    state: TraceState,
    details?: {
      queueItemId?: number;
      campaignId?: number;
      nodeId?: number;
      provider?: string;
      durationMs?: number;
      error?: string;
      callbackUrl?: string;
      metadata?: Record<string, unknown>;
    }
  ): void {
    if (!correlationId) return;

    const now = new Date().toISOString();
    const transition: TraceTransition = {
      timestamp: now,
      state,
      nodeId: details?.nodeId,
      provider: details?.provider,
      durationMs: details?.durationMs,
      error: details?.error,
      metadata: details?.metadata,
    };

    let trace = traceStore.get(correlationId);
    if (!trace) {
      trace = {
        correlationId,
        queueItemId: details?.queueItemId,
        campaignId: details?.campaignId,
        currentState: state,
        transitions: [],
        createdAt: now,
        updatedAt: now,
        callbackUrl: details?.callbackUrl,
      };
      traceStore.set(correlationId, trace);
    }

    trace.currentState = state;
    trace.updatedAt = now;
    trace.transitions.push(transition);

    if (details?.queueItemId && !trace.queueItemId) trace.queueItemId = details.queueItemId;
    if (details?.campaignId && !trace.campaignId) trace.campaignId = details.campaignId;
    if (details?.callbackUrl && !trace.callbackUrl) trace.callbackUrl = details.callbackUrl;

    if (TERMINAL_STATES.has(state)) {
      const createdMs = new Date(trace.createdAt).getTime();
      trace.totalDurationMs = Date.now() - createdMs;
    }

    if (traceStore.size > MAX_TRACES) {
      const oldest = Array.from(traceStore.entries())
        .sort((a, b) => new Date(a[1].updatedAt).getTime() - new Date(b[1].updatedAt).getTime())
        .slice(0, Math.floor(MAX_TRACES * 0.1));
      for (const [key] of oldest) {
        traceStore.delete(key);
      }
    }

    if (CALLBACK_STATES.has(state) && trace.callbackUrl && !trace.callbackFired) {
      this.fireCallback(trace);
    }
  },

  async fireCallback(trace: TraceRecord): Promise<void> {
    if (!trace.callbackUrl || trace.callbackFired) return;

    const payload = {
      correlationId: trace.correlationId,
      queueItemId: trace.queueItemId,
      status: trace.currentState,
      timestamp: trace.updatedAt,
      totalDurationMs: trace.totalDurationMs,
      transitions: trace.transitions.length,
    };

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(trace.callbackUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Mailforge-Event": "delivery_status",
          "X-Correlation-Id": trace.correlationId,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timeout);
      trace.callbackFired = true;

      log.info("callback_fired", {
        correlationId: trace.correlationId,
        status: trace.currentState,
        callbackStatus: response.status,
        callbackUrl: trace.callbackUrl,
      });
    } catch (err) {
      log.warn("callback_failed", {
        correlationId: trace.correlationId,
        error: err instanceof Error ? err.message : String(err),
        callbackUrl: trace.callbackUrl,
      });
    }
  },

  getTrace(correlationId: string): TraceRecord | null {
    return traceStore.get(correlationId) || null;
  },

  getActiveTraces(limit = 100, state?: TraceState): TraceRecord[] {
    const results: TraceRecord[] = [];
    const allTraces = Array.from(traceStore.values());
    for (const trace of allTraces) {
      if (state && trace.currentState !== state) continue;
      results.push(trace);
      if (results.length >= limit) break;
    }
    return results.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  },

  getStats(): {
    total: number;
    byState: Record<string, number>;
    callbacksFired: number;
    avgDurationMs: number;
  } {
    const byState: Record<string, number> = {};
    let callbacksFired = 0;
    let totalDuration = 0;
    let terminalCount = 0;

    const allTraces = Array.from(traceStore.values());
    for (const trace of allTraces) {
      byState[trace.currentState] = (byState[trace.currentState] || 0) + 1;
      if (trace.callbackFired) callbacksFired++;
      if (trace.totalDurationMs) {
        totalDuration += trace.totalDurationMs;
        terminalCount++;
      }
    }

    return {
      total: traceStore.size,
      byState,
      callbacksFired,
      avgDurationMs: terminalCount > 0 ? Math.round(totalDuration / terminalCount) : 0,
    };
  },

  searchTraces(query: {
    campaignId?: number;
    state?: TraceState;
    since?: string;
    limit?: number;
  }): TraceRecord[] {
    const limit = query.limit || 50;
    const sinceMs = query.since ? new Date(query.since).getTime() : 0;
    const results: TraceRecord[] = [];

    const allTraces = Array.from(traceStore.values());
    for (const trace of allTraces) {
      if (query.campaignId && trace.campaignId !== query.campaignId) continue;
      if (query.state && trace.currentState !== query.state) continue;
      if (sinceMs && new Date(trace.createdAt).getTime() < sinceMs) continue;
      results.push(trace);
      if (results.length >= limit) break;
    }

    return results.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  },
};
