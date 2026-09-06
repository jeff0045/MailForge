const TELEMETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ERRORS = 5000;
const MAX_SENDS = 10000;
const MAX_LATENCY_SAMPLES = 10000;

interface TelemetryError {
  timestamp: number;
  source: string;
  error: string;
  nodeId?: number;
  correlationId?: string;
  isp?: string;
}

interface TelemetrySendRecord {
  timestamp: number;
  nodeId: number;
  provider: string;
  recipientDomain: string;
  isp: string;
  responseTimeMs: number;
  correlationId?: string;
}

interface QueueLatencySample {
  timestamp: number;
  latencyMs: number;
}

export interface SloDefinition {
  name: string;
  target: number;
  unit: string;
  window: string;
}

export interface SloStatus {
  name: string;
  target: number;
  current: number;
  unit: string;
  window: string;
  met: boolean;
  violation: boolean;
}

const SLO_DEFINITIONS: SloDefinition[] = [
  { name: "queue_latency_p95", target: 30000, unit: "ms", window: "1h" },
  { name: "bounce_rate", target: 5, unit: "%", window: "24h" },
  { name: "error_rate", target: 2, unit: "%", window: "1h" },
  { name: "smtp_response_p95", target: 5000, unit: "ms", window: "1h" },
  { name: "delivery_success_rate", target: 95, unit: "%", window: "1h" },
];

const errorWindow: TelemetryError[] = [];
const sendWindow: TelemetrySendRecord[] = [];
const latencyWindow: QueueLatencySample[] = [];

function domainToIsp(domain: string): string {
  const d = (domain || "").toLowerCase();
  if (["gmail.com", "googlemail.com"].includes(d)) return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(d)) return "outlook";
  if (["yahoo.com", "ymail.com", "rocketmail.com"].includes(d)) return "yahoo";
  if (["aol.com"].includes(d)) return "aol";
  if (["icloud.com", "me.com", "mac.com"].includes(d)) return "apple";
  if (["protonmail.com", "proton.me", "pm.me"].includes(d)) return "proton";
  if (["mail.ru", "inbox.ru", "list.ru"].includes(d)) return "mailru";
  if (["yandex.com", "yandex.ru"].includes(d)) return "yandex";
  return "other";
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

export const telemetryCollector = {
  recordError(source: string, error: string, nodeId?: number, correlationId?: string, recipientEmail?: string) {
    const isp = recipientEmail ? domainToIsp(recipientEmail.split("@")[1] || "") : undefined;
    errorWindow.push({ timestamp: Date.now(), source, error, nodeId, correlationId, isp });
    if (errorWindow.length > MAX_ERRORS) {
      errorWindow.splice(0, errorWindow.length - MAX_ERRORS);
    }
  },

  recordSend(nodeId: number, provider: string, recipientEmail: string, responseTimeMs: number, correlationId?: string) {
    const recipientDomain = recipientEmail.split("@")[1] || "unknown";
    const isp = domainToIsp(recipientDomain);
    sendWindow.push({ timestamp: Date.now(), nodeId, provider, recipientDomain, isp, responseTimeMs, correlationId });
    if (sendWindow.length > MAX_SENDS) {
      sendWindow.splice(0, sendWindow.length - MAX_SENDS);
    }
  },

  recordQueueLatency(latencyMs: number) {
    latencyWindow.push({ timestamp: Date.now(), latencyMs });
    if (latencyWindow.length > MAX_LATENCY_SAMPLES) {
      latencyWindow.splice(0, latencyWindow.length - MAX_LATENCY_SAMPLES);
    }
  },

  getErrors(sinceMs?: number): TelemetryError[] {
    const cutoff = sinceMs || (Date.now() - TELEMETRY_WINDOW_MS);
    return errorWindow.filter(e => e.timestamp > cutoff);
  },

  getErrorsLast1h(): TelemetryError[] {
    return this.getErrors(Date.now() - 60 * 60 * 1000);
  },

  getErrorsLast24h(): TelemetryError[] {
    return this.getErrors(Date.now() - TELEMETRY_WINDOW_MS);
  },

  getTotalErrors24h(): number {
    return this.getErrorsLast24h().length;
  },

  getSends(sinceMs?: number): TelemetrySendRecord[] {
    const cutoff = sinceMs || (Date.now() - TELEMETRY_WINDOW_MS);
    return sendWindow.filter(s => s.timestamp > cutoff);
  },

  getSendsLast1h(): TelemetrySendRecord[] {
    return this.getSends(Date.now() - 60 * 60 * 1000);
  },

  getAvgResponseTimeMs(sinceMs?: number): number {
    const sends = this.getSends(sinceMs || Date.now() - 60 * 60 * 1000);
    if (sends.length === 0) return 0;
    const total = sends.reduce((sum, s) => sum + s.responseTimeMs, 0);
    return Math.round(total / sends.length);
  },

  getThroughputPerMinute(): number {
    const fiveMinAgo = Date.now() - 5 * 60 * 1000;
    const recentSends = sendWindow.filter(s => s.timestamp > fiveMinAgo);
    return Math.round(recentSends.length / 5);
  },

  getQueueLatencyStats(): { avg: number; p50: number; p95: number; p99: number; samples: number } {
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    const recent = latencyWindow.filter(l => l.timestamp > oneHourAgo);
    if (recent.length === 0) return { avg: 0, p50: 0, p95: 0, p99: 0, samples: 0 };

    const values = recent.map(l => l.latencyMs);
    const avg = Math.round(values.reduce((s, v) => s + v, 0) / values.length);
    return {
      avg,
      p50: percentile(values, 50),
      p95: percentile(values, 95),
      p99: percentile(values, 99),
      samples: values.length,
    };
  },

  getIspErrorBreakdown(): Record<string, { sends: number; errors: number; errorRate: number; avgResponseMs: number }> {
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    const recentSends = sendWindow.filter(s => s.timestamp > oneHourAgo);
    const recentErrors = errorWindow.filter(e => e.timestamp > oneHourAgo);

    const ispStats: Record<string, { sends: number; errors: number; totalResponseMs: number }> = {};

    for (const s of recentSends) {
      if (!ispStats[s.isp]) ispStats[s.isp] = { sends: 0, errors: 0, totalResponseMs: 0 };
      ispStats[s.isp].sends++;
      ispStats[s.isp].totalResponseMs += s.responseTimeMs;
    }

    for (const e of recentErrors) {
      const isp = e.isp || "other";
      if (!ispStats[isp]) ispStats[isp] = { sends: 0, errors: 0, totalResponseMs: 0 };
      ispStats[isp].errors++;
    }

    const result: Record<string, { sends: number; errors: number; errorRate: number; avgResponseMs: number }> = {};
    for (const [isp, stats] of Object.entries(ispStats)) {
      const total = stats.sends + stats.errors;
      result[isp] = {
        sends: stats.sends,
        errors: stats.errors,
        errorRate: total > 0 ? Math.round((stats.errors / total) * 10000) / 100 : 0,
        avgResponseMs: stats.sends > 0 ? Math.round(stats.totalResponseMs / stats.sends) : 0,
      };
    }

    return result;
  },

  getSmtpResponseP95(): number {
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    const recent = sendWindow.filter(s => s.timestamp > oneHourAgo);
    if (recent.length === 0) return 0;
    return percentile(recent.map(s => s.responseTimeMs), 95);
  },

  evaluateSlos(bounceRatePct: number): SloStatus[] {
    const latencyStats = this.getQueueLatencyStats();
    const sendsLast1h = this.getSendsLast1h();
    const errorsLast1h = this.getErrorsLast1h();
    const errorRatePct = sendsLast1h.length > 0 
      ? Math.round((errorsLast1h.length / (sendsLast1h.length + errorsLast1h.length)) * 10000) / 100
      : 0;
    const successRatePct = sendsLast1h.length > 0
      ? Math.round((sendsLast1h.length / (sendsLast1h.length + errorsLast1h.length)) * 10000) / 100
      : 100;
    const smtpP95 = this.getSmtpResponseP95();

    return SLO_DEFINITIONS.map(slo => {
      let current: number;
      switch (slo.name) {
        case "queue_latency_p95":
          current = latencyStats.p95;
          break;
        case "bounce_rate":
          current = bounceRatePct;
          break;
        case "error_rate":
          current = errorRatePct;
          break;
        case "smtp_response_p95":
          current = smtpP95;
          break;
        case "delivery_success_rate":
          current = successRatePct;
          break;
        default:
          current = 0;
      }

      const isLowerBetter = ["queue_latency_p95", "bounce_rate", "error_rate", "smtp_response_p95"].includes(slo.name);
      const met = isLowerBetter ? current <= slo.target : current >= slo.target;

      return {
        name: slo.name,
        target: slo.target,
        current: Math.round(current * 100) / 100,
        unit: slo.unit,
        window: slo.window,
        met,
        violation: !met,
      };
    });
  },
};
