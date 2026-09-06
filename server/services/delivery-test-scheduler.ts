import { storage } from "../storage";
import { log } from "../index";
import { alertSystem } from "./alert-system";
import { runGmailDeliveryTest, type DeliveryTestResult } from "./gmail-delivery-test";
import { getConnectionStatus } from "./gmail-oauth";
import { pool } from "../db";
import crypto from "crypto";

// T-OVH-10: separate morning OVH-only sweep config. Lives inside SchedulerConfig
// so it persists in the same KV row — single round-trip on boot, atomic update.
interface MorningOvhSweepConfig {
  enabled: boolean;
  hourUtc: number;     // default 7 (07:00 UTC = pre-business-hours warmup signal)
  minuteUtc: number;
}

interface SchedulerConfig {
  enabled: boolean;
  scheduleHourUtc: number;
  scheduleMinuteUtc: number;
  useOAuth: boolean;
  gmailEmail?: string;
  gmailAppPassword?: string;
  fromEmail: string;
  nodeIds?: number[];
  autoPauseOnSpam: boolean;
  spamThresholdPercent: number;
  notifyOnSuccess: boolean;
  // T-OVH-10: morning OVH-only seed sweep, independent of the existing daily run
  morningOvhSweep?: MorningOvhSweepConfig;
}

const DEFAULT_CONFIG: SchedulerConfig = {
  enabled: false,
  scheduleHourUtc: 8,
  scheduleMinuteUtc: 0,
  useOAuth: true,
  fromEmail: "noreply@play-777-now.com",
  autoPauseOnSpam: true,
  spamThresholdPercent: 20,
  notifyOnSuccess: false,
  morningOvhSweep: { enabled: false, hourUtc: 7, minuteUtc: 0 },
};

let schedulerConfig: SchedulerConfig = { ...DEFAULT_CONFIG };
let schedulerInterval: ReturnType<typeof setInterval> | null = null;
let lastRunDate: string | null = null;
let lastMorningOvhRunDate: string | null = null;
let isRunning = false;
const SCHED_KV_KEY = "delivery_test_scheduler_config";

async function persistSchedulerConfig(): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO system_kv (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [SCHED_KV_KEY, JSON.stringify(schedulerConfig)]
    );
  } catch (err) {
    log(`Failed to persist scheduler config: ${err}`, "delivery-scheduler");
  }
}

// T-OVH-10 (review fix #3): clamp + deep-merge morningOvhSweep so a partially
// persisted nested object can never produce NaN schedule math. Hour [0,23],
// minute [0,59]; anything else falls back to DEFAULT_CONFIG.morningOvhSweep.
function sanitizeMorningOvhSweep(raw: any): MorningOvhSweepConfig {
  const def = DEFAULT_CONFIG.morningOvhSweep!;
  const src = (raw && typeof raw === "object") ? raw : {};
  const h = Number(src.hourUtc);
  const m = Number(src.minuteUtc);
  return {
    enabled: !!src.enabled,
    hourUtc:   Number.isFinite(h) && h >= 0 && h <= 23 ? Math.floor(h) : def.hourUtc,
    minuteUtc: Number.isFinite(m) && m >= 0 && m <= 59 ? Math.floor(m) : def.minuteUtc,
  };
}

async function loadSchedulerConfigFromDb(): Promise<void> {
  try {
    const res = await pool.query(`SELECT value FROM system_kv WHERE key = $1`, [SCHED_KV_KEY]);
    if (res.rows.length > 0 && res.rows[0].value) {
      const saved = JSON.parse(res.rows[0].value);
      schedulerConfig = {
        ...DEFAULT_CONFIG,
        ...saved,
        // Deep-clean nested config — top-level spread alone would let a
        // partially-persisted object override DEFAULT_CONFIG.morningOvhSweep
        // and leave hour/minute undefined → NaN minute math → silent no-op.
        morningOvhSweep: sanitizeMorningOvhSweep(saved.morningOvhSweep),
      };
      log(`Scheduler config restored from database: enabled=${schedulerConfig.enabled}, morningOvhSweep=${schedulerConfig.morningOvhSweep?.enabled} @ ${schedulerConfig.morningOvhSweep?.hourUtc}:${String(schedulerConfig.morningOvhSweep?.minuteUtc).padStart(2, "0")} UTC`, "delivery-scheduler");
    }
  } catch (err) {
    log(`Failed to load scheduler config from DB: ${err}`, "delivery-scheduler");
  }
}

export function getDeliveryTestSchedulerConfig(): SchedulerConfig & { isRunning: boolean; lastRunDate: string | null } {
  return { ...schedulerConfig, isRunning, lastRunDate };
}

export async function updateDeliveryTestSchedulerConfig(updates: Partial<SchedulerConfig>): Promise<void> {
  // T-OVH-10 (review fix #3): same deep-merge + clamp on the write path so
  // bad client input can't poison the persisted config.
  const nextMorning = updates.morningOvhSweep !== undefined
    ? sanitizeMorningOvhSweep({ ...schedulerConfig.morningOvhSweep, ...updates.morningOvhSweep })
    : schedulerConfig.morningOvhSweep;
  schedulerConfig = { ...schedulerConfig, ...updates, morningOvhSweep: nextMorning };
  await persistSchedulerConfig();
  log(`Delivery test scheduler config updated and persisted: enabled=${schedulerConfig.enabled}, hour=${schedulerConfig.scheduleHourUtc}:${schedulerConfig.scheduleMinuteUtc} UTC, morningOvhSweep=${nextMorning?.enabled} @ ${nextMorning?.hourUtc}:${String(nextMorning?.minuteUtc).padStart(2, "0")} UTC`, "delivery-scheduler");
}

export async function startDeliveryTestScheduler(): Promise<void> {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
  }

  await loadSchedulerConfigFromDb();

  // T-OVH-10 (review fix #1+#2): recover BOTH last-run markers separately by
  // trigger label. Picking the latest run regardless of trigger had two bugs:
  //   (a) ovh-sweep rows could suppress today's regular scheduled run after
  //       a restart;
  //   (b) the morning sweep had no DB-backed marker at all, so a restart
  //       past 07:00 UTC would re-fire it the same day.
  // Single grouped query keeps boot O(1).
  try {
    const r = await pool.query<{ triggered: string; last_day: string }>(`
      SELECT triggered,
             to_char(MAX(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS last_day
      FROM delivery_test_runs
      WHERE created_at >= NOW() - INTERVAL '7 days'
      GROUP BY triggered
    `);
    for (const row of r.rows) {
      if (row.triggered === "ovh-sweep") {
        lastMorningOvhRunDate = row.last_day;
      } else {
        // Treat 'manual' and 'scheduled' (and any legacy label) as the same
        // anti-double-fire bucket — that's how the existing scheduler used it.
        if (!lastRunDate || row.last_day > lastRunDate) lastRunDate = row.last_day;
      }
    }
    log(`Recovered last-run markers from DB: scheduled=${lastRunDate ?? "none"}, ovhSweep=${lastMorningOvhRunDate ?? "none"}`, "delivery-scheduler");
  } catch (err) {
    log(`Failed to recover last-run markers: ${err}`, "delivery-scheduler");
  }

  schedulerInterval = setInterval(() => {
    checkAndRunScheduledTest();
    // T-OVH-10: morning OVH-only seed sweep runs on the same minute tick.
    // Same anti-double-fire (lastMorningOvhRunDate) + isRunning guard.
    checkAndRunMorningOvhSweep();
  }, 60_000);

  log(`Delivery test scheduler started — checking every minute for schedule at ${schedulerConfig.scheduleHourUtc}:${String(schedulerConfig.scheduleMinuteUtc).padStart(2, "0")} UTC`, "delivery-scheduler");
}

export function stopDeliveryTestScheduler(): void {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    log("Delivery test scheduler stopped", "delivery-scheduler");
  }
}

async function checkAndRunScheduledTest(): Promise<void> {
  if (!schedulerConfig.enabled || isRunning) return;

  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);

  if (lastRunDate === todayStr) return;

  const scheduleMinute = schedulerConfig.scheduleHourUtc * 60 + schedulerConfig.scheduleMinuteUtc;
  const nowMinute = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (nowMinute >= scheduleMinute) {
    lastRunDate = todayStr;
    log(`Scheduled delivery test triggered for ${todayStr} (scheduled=${schedulerConfig.scheduleHourUtc}:${String(schedulerConfig.scheduleMinuteUtc).padStart(2, "0")} UTC, actual=${now.getUTCHours()}:${String(now.getUTCMinutes()).padStart(2, "0")} UTC)`, "delivery-scheduler");
    try {
      await executeDeliveryTest("scheduled");
    } catch (err) {
      log(`Scheduled delivery test failed: ${err}`, "delivery-scheduler");
    }
  }
}

// T-OVH-10: morning sweep checker — mirrors checkAndRunScheduledTest but only
// targets OVH (smtp-type) nodes. Auto-discovers fleet at run time so newly added
// IPs are picked up without config edits.
async function checkAndRunMorningOvhSweep(): Promise<void> {
  const cfg = schedulerConfig.morningOvhSweep;
  if (!cfg || !cfg.enabled || isRunning) return;

  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  if (lastMorningOvhRunDate === todayStr) return;

  const scheduleMinute = cfg.hourUtc * 60 + cfg.minuteUtc;
  const nowMinute = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (nowMinute < scheduleMinute) return;

  lastMorningOvhRunDate = todayStr;

  try {
    const allNodes = await storage.getNodes();
    // OVH = smtp type. Skip offline; warmup/active/paused all eligible — we WANT
    // to score paused ones to know when to auto-resume in T-OVH-11.
    const ovhIds = allNodes.filter(n => n.type === "smtp" && n.status !== "offline").map(n => n.id);
    if (ovhIds.length === 0) {
      log("Morning OVH sweep skipped — no eligible OVH nodes", "delivery-scheduler");
      return;
    }
    log(`Morning OVH sweep triggered for ${todayStr} — ${ovhIds.length} IPs (scheduled=${cfg.hourUtc}:${String(cfg.minuteUtc).padStart(2, "0")} UTC)`, "delivery-scheduler");
    await executeDeliveryTest("scheduled", { nodeIdsOverride: ovhIds, runIdPrefix: "ovh-sweep", triggeredLabel: "ovh-sweep" });
  } catch (err) {
    log(`Morning OVH sweep failed: ${err instanceof Error ? err.message : String(err)}`, "delivery-scheduler");
  }
}

export async function executeDeliveryTest(
  triggered: "manual" | "scheduled" = "manual",
  options: { nodeIdsOverride?: number[]; runIdPrefix?: string; triggeredLabel?: string } = {},
): Promise<{
  runId: string;
  results: DeliveryTestResult[];
  summary: {
    totalNodes: number;
    inbox: number;
    spam: number;
    notFound: number;
    failed: number;
    inboxRate: number;
    overallStatus: string;
  };
}> {
  if (isRunning) {
    throw new Error("A delivery test is already running.");
  }

  isRunning = true;
  // T-OVH-10: callers (e.g. morning OVH sweep) can prefix the runId so it's
  // distinguishable in DB / logs ("ovh-sweep-…" vs "run-…").
  const runIdPrefix = options.runIdPrefix || "run";
  const runId = `${runIdPrefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const triggeredLabel = options.triggeredLabel || triggered;
  const startTime = Date.now();
  let runDbId: number | null = null;

  try {
    const oauthStatus = await getConnectionStatus();

    if (schedulerConfig.useOAuth && !oauthStatus.connected) {
      throw new Error("OAuth mode selected but Gmail is not connected. Complete the OAuth flow at /api/gmail/auth or switch to IMAP mode.");
    }

    const useOAuth = schedulerConfig.useOAuth && oauthStatus.connected;

    if (!useOAuth && (!schedulerConfig.gmailEmail || !schedulerConfig.gmailAppPassword)) {
      throw new Error("IMAP mode requires Gmail email and app password. Configure via POST /api/delivery-test/config.");
    }

    const targetEmail = useOAuth ? oauthStatus.email! : schedulerConfig.gmailEmail!;

    const run = await storage.createDeliveryTestRun({
      runId,
      mode: useOAuth ? "oauth" : "imap",
      targetEmail,
      fromEmail: schedulerConfig.fromEmail,
      totalNodes: 0,
      nodesInbox: 0,
      nodesSpam: 0,
      nodesNotFound: 0,
      nodesFailed: 0,
      overallStatus: "running",
      triggered: triggeredLabel,
    });
    runDbId = run.id;

    log(`Delivery test ${runId} started (${triggeredLabel}, ${useOAuth ? "OAuth" : "IMAP"} → ${targetEmail})`, "delivery-scheduler");

    // T-OVH-10: nodeIdsOverride takes precedence over the persisted scheduler
    // filter, letting the morning OVH sweep target a freshly-discovered fleet
    // without mutating user config.
    const effectiveNodeIds = options.nodeIdsOverride ?? schedulerConfig.nodeIds;
    const results = await runGmailDeliveryTest({
      gmailEmail: schedulerConfig.gmailEmail,
      gmailAppPassword: schedulerConfig.gmailAppPassword,
      useOAuth,
      fromEmail: schedulerConfig.fromEmail,
      nodeIds: effectiveNodeIds,
    });

    for (const r of results) {
      try {
        await storage.createDeliveryTestResult({
          runId,
          nodeId: r.nodeId,
          nodeName: r.nodeName,
          nodeHost: r.nodeHost,
          smtpSendSuccess: r.smtpSendSuccess,
          smtpError: r.smtpError || null,
          deliveryStatus: r.deliveryStatus,
          deliveryFolder: r.deliveryFolder || null,
          messageId: r.messageId || null,
          dkimVerified: r.dkimHeader || null,
          spfResult: r.spfResult || null,
          authResults: r.authResults || null,
          durationMs: r.duration || null,
        });
      } catch (dbErr) {
        log(`Failed to save result for node ${r.nodeId}: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`, "delivery-scheduler");
      }

      // T-OVH-10: dual-write granular per-IP score row so /api/v1/ovh/health
      // and the (T-OVH-11) auto-pause logic can aggregate fast without joining
      // delivery_test_results. Tolerate failure — score writes must never
      // poison the parent run.
      try {
        await storage.createNodeSeedScore({
          nodeId: r.nodeId,
          runId,
          seedAccount: targetEmail,
          recipientIsp: "gmail",
          deliveryStatus: r.deliveryStatus,
          smtpSendSuccess: r.smtpSendSuccess,
          triggered: triggeredLabel,
          durationMs: r.duration ?? null,
        });
      } catch (seedErr) {
        log(`Failed to save seed score for node ${r.nodeId}: ${seedErr instanceof Error ? seedErr.message : String(seedErr)}`, "delivery-scheduler");
      }
    }

    const inbox = results.filter(r => r.deliveryStatus === "delivered_inbox").length;
    const spam = results.filter(r => r.deliveryStatus === "delivered_spam").length;
    const notFound = results.filter(r => r.deliveryStatus === "not_found").length;
    const failed = results.filter(r => !r.smtpSendSuccess).length;
    const totalNodes = results.length;
    const successfullySent = results.filter(r => r.smtpSendSuccess).length;
    const inboxRate = successfullySent > 0 ? parseFloat(((inbox / successfullySent) * 100).toFixed(2)) : 0;
    const spamPercent = successfullySent > 0 ? (spam / successfullySent) * 100 : 0;

    let overallStatus = "healthy";
    if (failed === totalNodes) {
      overallStatus = "critical";
    } else if (spam > 0 && spamPercent >= schedulerConfig.spamThresholdPercent) {
      overallStatus = "critical";
    } else if (spam > 0) {
      overallStatus = "warning";
    } else if (notFound > totalNodes * 0.3) {
      overallStatus = "degraded";
    }

    const durationMs = Date.now() - startTime;

    await storage.updateDeliveryTestRun(run.id, {
      totalNodes,
      nodesInbox: inbox,
      nodesSpam: spam,
      nodesNotFound: notFound,
      nodesFailed: failed,
      inboxRate: String(inboxRate),
      overallStatus,
      durationMs,
    });

    (global as any).__lastDeliveryTestResults = results;
    (global as any).__lastDeliveryTestTime = new Date().toISOString();

    log(`Delivery test ${runId} complete: ${inbox} inbox, ${spam} spam, ${notFound} not found, ${failed} failed (${inboxRate}% inbox rate)`, "delivery-scheduler");

    const spamNodes = results.filter(r => r.deliveryStatus === "delivered_spam");
    if (spamNodes.length > 0) {
      const shouldAutoPause = schedulerConfig.autoPauseOnSpam && spamPercent >= schedulerConfig.spamThresholdPercent;

      for (const spamNode of spamNodes) {
        await alertSystem.sendAlert({
          type: "delivery_test_spam",
          severity: spamPercent >= schedulerConfig.spamThresholdPercent ? "critical" : "warning",
          title: `Node ${spamNode.nodeName} delivering to SPAM`,
          message: `Delivery test detected that node "${spamNode.nodeName}" (${spamNode.nodeHost}) is landing in Gmail spam folder. Spam rate: ${spamPercent.toFixed(1)}% (threshold: ${schedulerConfig.spamThresholdPercent}%). ${shouldAutoPause ? "Auto-pause is enabled — node will be paused." : "Consider pausing this node to protect sender reputation."}`,
          resourceType: "node",
          resourceId: spamNode.nodeId,
          metadata: {
            runId,
            nodeId: spamNode.nodeId,
            nodeName: spamNode.nodeName,
            deliveryFolder: spamNode.deliveryFolder,
            dkimHeader: spamNode.dkimHeader,
            authResults: spamNode.authResults,
            spamPercent,
            threshold: schedulerConfig.spamThresholdPercent,
          },
          timestamp: new Date(),
        });

        if (shouldAutoPause) {
          log(`Auto-pausing node ${spamNode.nodeId} (${spamNode.nodeName}) — spam rate ${spamPercent.toFixed(1)}% >= threshold ${schedulerConfig.spamThresholdPercent}%`, "delivery-scheduler");
          await storage.updateNode(spamNode.nodeId, { status: "draining" }, { actor: "system:delivery-test-scheduler" });
        }
      }
    }

    const failedNodes = results.filter(r => !r.smtpSendSuccess);
    if (failedNodes.length > 0) {
      await alertSystem.sendAlert({
        type: "delivery_test_failed",
        severity: failedNodes.length === totalNodes ? "critical" : "warning",
        title: `${failedNodes.length}/${totalNodes} nodes failed SMTP delivery test`,
        message: `Delivery test detected ${failedNodes.length} node(s) failing to send test emails: ${failedNodes.map(n => `${n.nodeName} (${n.smtpError})`).join(", ")}`,
        resourceType: "system",
        metadata: {
          runId,
          failedNodes: failedNodes.map(n => ({
            nodeId: n.nodeId,
            nodeName: n.nodeName,
            error: n.smtpError,
          })),
        },
        timestamp: new Date(),
      });
    }

    if (schedulerConfig.notifyOnSuccess && overallStatus === "healthy" && spamNodes.length === 0 && failedNodes.length === 0) {
      await alertSystem.sendAlert({
        type: "delivery_test_spam",
        severity: "info",
        title: "Daily Delivery Test Passed",
        message: `All ${totalNodes} nodes delivered to inbox successfully. Inbox rate: ${inboxRate}%. Test duration: ${(durationMs / 1000).toFixed(1)}s.`,
        resourceType: "system",
        metadata: { runId, totalNodes, inboxRate },
        timestamp: new Date(),
      }, true);
    }

    const summary = { totalNodes, inbox, spam, notFound, failed, inboxRate, overallStatus };
    return { runId, results, summary };
  } catch (err) {
    const durationMs = Date.now() - startTime;
    const errorMsg = err instanceof Error ? err.message : String(err);

    if (runDbId) {
      try {
        await storage.updateDeliveryTestRun(runDbId, {
          overallStatus: "failed",
          durationMs,
        });
      } catch (dbErr) {
        log(`Failed to mark run ${runId} as failed in DB: ${dbErr}`, "delivery-scheduler");
      }
    }

    log(`Delivery test ${runId} FAILED: ${errorMsg}`, "delivery-scheduler");
    throw err;
  } finally {
    isRunning = false;
  }
}

export function getDeliveryTestSchedulerStatus(): {
  enabled: boolean;
  isRunning: boolean;
  lastRunDate: string | null;
  nextRunUtc: string | null;
  config: SchedulerConfig;
} {
  let nextRunUtc: string | null = null;
  if (schedulerConfig.enabled) {
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const next = new Date(now);
    next.setUTCHours(schedulerConfig.scheduleHourUtc, schedulerConfig.scheduleMinuteUtc, 0, 0);
    if (lastRunDate === todayStr || next <= now) {
      next.setUTCDate(next.getUTCDate() + 1);
    }
    nextRunUtc = next.toISOString();
  }

  return {
    enabled: schedulerConfig.enabled,
    isRunning,
    lastRunDate,
    nextRunUtc,
    config: { ...schedulerConfig },
  };
}
