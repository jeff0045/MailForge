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
    // Generic `email` key: same mask as recipient/fromEmail. Added 2026-08-08
    // (audit): arbitrary slog calls passing `{ email }` previously leaked the
    // full address into logs. Guard: script/test-logger-generic-email-redaction.ts
    field: "email",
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

const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

const configuredLevel = (process.env.LOG_LEVEL as LogLevel) || "info";
const minLevel = LOG_LEVELS[configuredLevel] || LOG_LEVELS.info;

function consoleLog(level: LogLevel, service: string, event: string, details: Record<string, unknown>) {
  if (LOG_LEVELS[level] < minLevel) return;
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service,
    event,
    ...details,
  };
  const json = JSON.stringify(entry);
  if (level === "error" || level === "fatal") {
    console.error(json);
  } else if (level === "warn") {
    console.warn(json);
  } else {
    console.log(json);
  }
}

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

function buildLogger(service: string, defaults: Record<string, unknown> = {}): Logger {
  function logAt(level: LogLevel, event: string, details?: Partial<StructuredLogEntry>) {
    const merged = { ...defaults, ...(details || {}) };
    const redacted = redactPii(merged);
    consoleLog(level, service, event, redacted);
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
      return buildLogger(childService, childDefaults);
    },
  };
}

export function createLogger(service: string): Logger {
  return buildLogger(service);
}

export const slog = createLogger("mailforge");
