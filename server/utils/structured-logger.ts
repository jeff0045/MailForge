import pino from "pino";

export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";

export interface StructuredLogEntry {
  timestamp?: string;
  level?: LogLevel;
  service?: string;
  event?: string;
  correlationId?: string;
  nodeId?: number;
  queueItemId?: number;
  campaignId?: number;
  recipient?: string;
  provider?: string;
  durationMs?: number;
  attempt?: number;
  isp?: string;
  errorCode?: number;
  error?: string;
  [key: string]: unknown;
}

const PII_PATTERNS: Array<{ field: string; mask: (val: string) => string }> = [
  {
    field: "recipient",
    mask: (val: string) => {
      if (!val || !val.includes("@")) return "[REDACTED]";
      const [local, domain] = val.split("@");
      return `${local.substring(0, 2)}***@${domain}`;
    },
  },
  {
    field: "recipientEmail",
    mask: (val: string) => {
      if (!val || !val.includes("@")) return "[REDACTED]";
      const [local, domain] = val.split("@");
      return `${local.substring(0, 2)}***@${domain}`;
    },
  },
  {
    field: "fromEmail",
    mask: (val: string) => {
      if (!val || !val.includes("@")) return "[REDACTED]";
      const [local, domain] = val.split("@");
      return `${local.substring(0, 2)}***@${domain}`;
    },
  },
  {
    field: "ip",
    mask: (val: string) => {
      if (!val) return "[REDACTED]";
      const parts = val.split(".");
      if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
      return "[REDACTED]";
    },
  },
  {
    field: "ipAddress",
    mask: (val: string) => {
      if (!val) return "[REDACTED]";
      const parts = val.split(".");
      if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
      return "[REDACTED]";
    },
  },
];

const PII_FIELD_SET = new Set(PII_PATTERNS.map(p => p.field));
const PII_MAP = new Map(PII_PATTERNS.map(p => [p.field, p.mask]));

function redactPii(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === "") continue;
    if (PII_FIELD_SET.has(key) && typeof value === "string") {
      result[key] = PII_MAP.get(key)!(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

const pinoLevel = (process.env.LOG_LEVEL as string) || "info";

const rootPino = pino({
  level: pinoLevel,
  formatters: {
    level(label: string) {
      return { level: label };
    },
  },
  timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
  messageKey: "event",
  base: null,
});

export interface LoggerContext {
  service: string;
  correlationId?: string;
  nodeId?: number;
  campaignId?: number;
}

export interface Logger {
  info(event: string, details?: Partial<StructuredLogEntry>): void;
  warn(event: string, details?: Partial<StructuredLogEntry>): void;
  error(event: string, details?: Partial<StructuredLogEntry>): void;
  debug(event: string, details?: Partial<StructuredLogEntry>): void;
  fatal(event: string, details?: Partial<StructuredLogEntry>): void;
  child(ctx: Partial<LoggerContext>): Logger;
}

function buildLogger(pinoInstance: pino.Logger, service: string, defaults: Record<string, unknown> = {}): Logger {
  function logAt(level: "info" | "warn" | "error" | "debug" | "fatal", event: string, details?: Partial<StructuredLogEntry>) {
    const merged = { service, ...defaults, ...(details || {}) };
    const redacted = redactPii(merged);
    pinoInstance[level](redacted, event);
  }

  return {
    info: (event, details) => logAt("info", event, details),
    warn: (event, details) => logAt("warn", event, details),
    error: (event, details) => logAt("error", event, details),
    debug: (event, details) => logAt("debug", event, details),
    fatal: (event, details) => logAt("fatal", event, details),
    child(ctx: Partial<LoggerContext>): Logger {
      const childService = ctx.service || service;
      const childDefaults = { ...defaults };
      if (ctx.correlationId) childDefaults.correlationId = ctx.correlationId;
      if (ctx.nodeId) childDefaults.nodeId = ctx.nodeId;
      if (ctx.campaignId) childDefaults.campaignId = ctx.campaignId;
      return buildLogger(pinoInstance, childService, childDefaults);
    },
  };
}

export function createLogger(service: string): Logger {
  return buildLogger(rootPino, service);
}

export const slog = createLogger("mailforge");
