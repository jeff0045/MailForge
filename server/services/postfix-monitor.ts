import { exec } from "child_process";
import { promisify } from "util";
import { createReadStream, statSync, existsSync } from "fs";
import { createInterface } from "readline";
import { createLogger } from "../utils/structured-logger";

const log = createLogger("postfix-monitor");
const execAsync = promisify(exec);

const MAIL_LOG = process.env.POSTFIX_LOG_PATH || "/var/log/mail.log";
const POLL_INTERVAL_MS = 60_000;

const STATUS_LINE = /postfix\/(?:smtp|lmtp|local|virtual)\[\d+\]: ([A-F0-9]+): to=<([^>]+)>.*?status=(sent|deferred|bounced)\s+\(([^)]*)\)/;

interface HourBucket {
  sent: number;
  deferred: number;
  bounced: number;
  byHost: Map<string, { sent: number; deferred: number; bounced: number }>;
  topDeferReasons: Map<string, number>;
  topBounceReasons: Map<string, number>;
}

interface PostfixSnapshot {
  available: boolean;
  unavailableReason?: string;
  mailqDepthMessages: number;
  mailqDepthKbytes: number;
  lastScrapedAt: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  totals: { sent: number; deferred: number; bounced: number };
  byRecipientHost: Array<{ host: string; sent: number; deferred: number; bounced: number }>;
  topDeferReasons: Array<{ reason: string; count: number }>;
  topBounceReasons: Array<{ reason: string; count: number }>;
  realDeliveryRate: number | null;
  hardBounceRate: number | null;
}

class PostfixMonitor {
  private fileOffset = 0;
  private fileInode = 0;
  private buckets: Map<string, HourBucket> = new Map();
  private mailqDepthMessages = 0;
  private mailqDepthKbytes = 0;
  private lastScrapedAt: Date | null = null;
  private timer: NodeJS.Timeout | null = null;
  private logUnavailable: string | null = null;
  private mailqUnavailable: string | null = null;

  start(): void {
    if (this.timer) return;

    if (!existsSync(MAIL_LOG)) {
      this.logUnavailable = `Postfix log not found at ${MAIL_LOG}`;
      log.warn("log_unavailable", { path: MAIL_LOG, reason: "not_found" });
    } else {
      try {
        const st = statSync(MAIL_LOG);
        this.fileInode = st.ino;
        this.fileOffset = Math.max(0, st.size - 256_000);
      } catch (err) {
        this.logUnavailable = `Postfix log not readable: ${err instanceof Error ? err.message : err}`;
        log.warn("log_unavailable", { path: MAIL_LOG, reason: String(err) });
      }
    }

    this.tick().catch(err => log.warn("first_tick_failed", { error: String(err) }));
    this.timer = setInterval(() => {
      this.tick().catch(err => log.warn("tick_failed", { error: String(err) }));
    }, POLL_INTERVAL_MS);
    log.info("started", { path: MAIL_LOG, intervalMs: POLL_INTERVAL_MS });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    await Promise.all([this.scrapeLog(), this.checkMailq()]);
    this.pruneOldBuckets();
    this.lastScrapedAt = new Date();
  }

  private async scrapeLog(): Promise<void> {
    if (this.logUnavailable) return;
    if (!existsSync(MAIL_LOG)) return;

    let st: import("fs").Stats;
    try {
      st = statSync(MAIL_LOG);
    } catch {
      return;
    }

    if (st.ino !== this.fileInode) {
      // Log was rotated — start from the beginning of the new file.
      this.fileInode = st.ino;
      this.fileOffset = 0;
    }

    if (st.size <= this.fileOffset) return;

    const stream = createReadStream(MAIL_LOG, {
      start: this.fileOffset,
      end: st.size - 1,
      encoding: "utf8",
    });

    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let parsed = 0;
    for await (const line of rl) {
      const m = line.match(STATUS_LINE);
      if (!m) continue;
      const [, , recipient, status, reason] = m;
      const hostMatch = recipient.match(/@([^>]+)/);
      const host = hostMatch ? hostMatch[1].toLowerCase() : "unknown";
      this.record(status as "sent" | "deferred" | "bounced", host, reason);
      parsed++;
    }
    this.fileOffset = st.size;
    if (parsed > 0) {
      log.info("scrape_chunk", { lines: parsed, newOffset: this.fileOffset });
    }
  }

  private record(status: "sent" | "deferred" | "bounced", host: string, reason: string): void {
    const bucketKey = new Date().toISOString().slice(0, 13); // hour-resolution
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        sent: 0,
        deferred: 0,
        bounced: 0,
        byHost: new Map(),
        topDeferReasons: new Map(),
        topBounceReasons: new Map(),
      };
      this.buckets.set(bucketKey, bucket);
    }
    bucket[status]++;

    let hostStats = bucket.byHost.get(host);
    if (!hostStats) {
      hostStats = { sent: 0, deferred: 0, bounced: 0 };
      bucket.byHost.set(host, hostStats);
    }
    hostStats[status]++;

    if (status === "deferred") {
      const trimmed = reason.slice(0, 200);
      bucket.topDeferReasons.set(trimmed, (bucket.topDeferReasons.get(trimmed) || 0) + 1);
    } else if (status === "bounced") {
      const trimmed = reason.slice(0, 200);
      bucket.topBounceReasons.set(trimmed, (bucket.topBounceReasons.get(trimmed) || 0) + 1);
    }
  }

  private pruneOldBuckets(): void {
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 13);
    for (const key of this.buckets.keys()) {
      if (key < cutoff) this.buckets.delete(key);
    }
  }

  private async checkMailq(): Promise<void> {
    try {
      // `postqueue -p` prints a queue summary; the last line looks like
      //   `-- 16577 Kbytes in 1292 Requests.` when there are messages, or
      //   `Mail queue is empty` when not.
      const { stdout } = await execAsync("postqueue -p 2>/dev/null | tail -1", {
        timeout: 5000,
      });
      const trimmed = stdout.trim();
      if (/Mail queue is empty/i.test(trimmed)) {
        this.mailqDepthMessages = 0;
        this.mailqDepthKbytes = 0;
        this.mailqUnavailable = null;
        return;
      }
      const m = trimmed.match(/(\d+)\s+Kbytes\s+in\s+(\d+)\s+Requests/i);
      if (m) {
        this.mailqDepthKbytes = parseInt(m[1], 10);
        this.mailqDepthMessages = parseInt(m[2], 10);
        this.mailqUnavailable = null;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.mailqUnavailable !== msg) {
        log.warn("mailq_unavailable", { error: msg });
        this.mailqUnavailable = msg;
      }
    }
  }

  snapshot(hoursBack = 8): PostfixSnapshot {
    const cutoff = new Date(Date.now() - hoursBack * 3600 * 1000).toISOString().slice(0, 13);
    const totals = { sent: 0, deferred: 0, bounced: 0 };
    const hostAgg = new Map<string, { sent: number; deferred: number; bounced: number }>();
    const deferReasons = new Map<string, number>();
    const bounceReasons = new Map<string, number>();

    let windowStart: string | null = null;
    for (const [key, bucket] of this.buckets) {
      if (key < cutoff) continue;
      if (!windowStart || key < windowStart) windowStart = key;
      totals.sent += bucket.sent;
      totals.deferred += bucket.deferred;
      totals.bounced += bucket.bounced;
      for (const [host, stats] of bucket.byHost) {
        const acc = hostAgg.get(host) || { sent: 0, deferred: 0, bounced: 0 };
        acc.sent += stats.sent;
        acc.deferred += stats.deferred;
        acc.bounced += stats.bounced;
        hostAgg.set(host, acc);
      }
      for (const [reason, count] of bucket.topDeferReasons) {
        deferReasons.set(reason, (deferReasons.get(reason) || 0) + count);
      }
      for (const [reason, count] of bucket.topBounceReasons) {
        bounceReasons.set(reason, (bounceReasons.get(reason) || 0) + count);
      }
    }

    const totalAttempts = totals.sent + totals.deferred + totals.bounced;
    const realDeliveryRate = totalAttempts > 0
      ? Math.round(1000 * totals.sent / totalAttempts) / 10
      : null;
    const hardBounceRate = totalAttempts > 0
      ? Math.round(1000 * totals.bounced / totalAttempts) / 10
      : null;

    const byHost = Array.from(hostAgg.entries())
      .map(([host, stats]) => ({ host, ...stats }))
      .sort((a, b) => (b.sent + b.deferred + b.bounced) - (a.sent + a.deferred + a.bounced))
      .slice(0, 20);

    const topDefer = Array.from(deferReasons.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const topBounce = Array.from(bounceReasons.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    return {
      available: !this.logUnavailable,
      unavailableReason: this.logUnavailable || undefined,
      mailqDepthMessages: this.mailqDepthMessages,
      mailqDepthKbytes: this.mailqDepthKbytes,
      lastScrapedAt: this.lastScrapedAt ? this.lastScrapedAt.toISOString() : null,
      windowStart: windowStart ? `${windowStart}:00:00Z` : null,
      windowEnd: new Date().toISOString(),
      totals,
      byRecipientHost: byHost,
      topDeferReasons: topDefer,
      topBounceReasons: topBounce,
      realDeliveryRate,
      hardBounceRate,
    };
  }
}

export const postfixMonitor = new PostfixMonitor();
