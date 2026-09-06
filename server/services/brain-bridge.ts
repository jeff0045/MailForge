import { db } from "../db";
import { sql } from "drizzle-orm";

const BRAIN_URL = process.env.BRAIN_URL || "http://142.44.211.13:5001";
const BRAIN_API_KEY = process.env.BRAIN_API_KEY || "";
// MAILFORGE_GITHUB_TOKEN was a plaintext env-var duplicate of the
// GITHUB_PERSONAL_ACCESS_TOKEN secret (removed 2026-07-03 — it sat in the
// git-tracked .replit userenv block). Prefer the secret; keep the old name
// as a fallback for the OVH prod .env.production until its next rotation.
const GITHUB_TOKEN = process.env.GITHUB_PERSONAL_ACCESS_TOKEN || process.env.MAILFORGE_GITHUB_TOKEN || "";
const GITHUB_REPO = process.env.MAILFORGE_GITHUB_REPO || "jeff0045/MailForge";
const AUDIT_INTERVAL_MS = 30 * 60 * 1000;

interface HealthMetrics {
  totalQueued: number;
  totalProcessing: number;
  totalSent: number;
  totalFailed: number;
  totalBounced: number;
  totalSuppressed: number;
  staleItems: number;
  failRate: number;
  bounceRate: number;
  providerHealth: Array<{ provider: string; sent: number; failed: number; failRate: number }>;
  activeNodes: number;
  pausedNodes: number;
}

interface Problem {
  type: string;
  severity: "critical" | "warning" | "info";
  message: string;
  data: Record<string, unknown>;
}

let lastAuditResult: {
  timestamp: string;
  metrics: HealthMetrics | null;
  problems: Problem[];
  brainReachable: boolean;
  reportsSent: number;
} | null = null;

let auditInterval: ReturnType<typeof setInterval> | null = null;

async function getHealthMetrics(): Promise<HealthMetrics> {
  const since = new Date(Date.now() - 60 * 60 * 1000);

  const staleThreshold = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const [queueStats, staleResult, providerStats, nodeStats, suppressedResult, cleanedUp] = await Promise.all([
    db.execute(sql`
      SELECT
        status,
        COUNT(*)::int as count
      FROM send_queue
      WHERE source = 'brain_api' AND created_at >= ${since}
      GROUP BY status
    `),
    db.execute(sql`
      SELECT COUNT(*)::int as stale_count
      FROM send_queue
      WHERE source = 'brain_api'
        AND status IN ('queued', 'processing')
        AND created_at < ${staleThreshold}
    `),
    db.execute(sql`
      SELECT
        COALESCE(provider_name, 'unknown') as provider,
        COUNT(*) FILTER (WHERE status IN ('sent','delivered'))::int as sent,
        COUNT(*) FILTER (WHERE status = 'failed')::int as failed
      FROM send_queue
      WHERE source = 'brain_api' AND created_at >= ${since}
        AND provider_name IS NOT NULL
      GROUP BY provider_name
    `),
    db.execute(sql`
      SELECT
        status,
        COUNT(*)::int as count
      FROM nodes
      GROUP BY status
    `),
    db.execute(sql`
      SELECT COUNT(*)::int as suppressed_count
      FROM send_queue
      WHERE source = 'brain_api' AND created_at >= ${since}
        AND status = 'failed'
        AND provider_name IS NULL
        AND (error LIKE '%suppressed%' OR error LIKE '%Stale:%')
    `),
    db.execute(sql`
      UPDATE send_queue
      SET status = 'failed', error = 'Stale: stuck in processing for >2h, auto-cleaned'
      WHERE source = 'brain_api'
        AND status = 'processing'
        AND created_at < ${staleThreshold}
      RETURNING id
    `),
  ]);

  const cleanedCount = (cleanedUp as any).rows?.length || 0;
  if (cleanedCount > 0) {
    console.log(`[BrainBridge] Auto-cleaned ${cleanedCount} stale processing items`);
  }

  const statusMap: Record<string, number> = {};
  for (const row of queueStats.rows) {
    statusMap[(row as any).status] = (row as any).count;
  }

  const totalSent = statusMap["sent"] || 0;
  const totalFailed = statusMap["failed"] || 0;
  const totalBounced = statusMap["bounced"] || 0;
  const totalQueued = statusMap["queued"] || 0;
  const totalProcessing = statusMap["processing"] || 0;
  const totalSuppressed = Number((suppressedResult.rows[0] as any)?.suppressed_count) || 0;
  const realFailed = totalFailed - totalSuppressed;
  const totalAttempted = totalSent + realFailed;

  const providerHealth = providerStats.rows.map((r: any) => ({
    provider: r.provider,
    sent: r.sent,
    failed: r.failed,
    failRate: (r.sent + r.failed) > 0 ? Math.round((r.failed / (r.sent + r.failed)) * 100) : 0,
  }));

  const nodeMap: Record<string, number> = {};
  for (const row of nodeStats.rows) {
    nodeMap[(row as any).status] = (row as any).count;
  }

  return {
    totalQueued,
    totalProcessing,
    totalSent,
    totalFailed,
    totalBounced,
    totalSuppressed,
    staleItems: (staleResult.rows[0] as any)?.stale_count || 0,
    failRate: totalAttempted > 0 ? Math.round((realFailed / totalAttempted) * 100) : 0,
    bounceRate: totalAttempted > 0 ? Math.round((totalBounced / totalAttempted) * 100) : 0,
    providerHealth,
    activeNodes: nodeMap["active"] || 0,
    pausedNodes: nodeMap["paused"] || 0,
  };
}

function detectProblems(metrics: HealthMetrics): Problem[] {
  const problems: Problem[] = [];

  if (metrics.staleItems >= 2000) {
    problems.push({
      type: "stale_queue",
      severity: "critical",
      message: `${metrics.staleItems} stale queue items (>2h old, still queued/processing)`,
      data: { staleCount: metrics.staleItems },
    });
  } else if (metrics.staleItems >= 500) {
    problems.push({
      type: "stale_queue",
      severity: "warning",
      message: `${metrics.staleItems} stale queue items detected`,
      data: { staleCount: metrics.staleItems },
    });
  }

  if (metrics.failRate >= 25) {
    problems.push({
      type: "high_failure_rate",
      severity: "critical",
      message: `Failure rate at ${metrics.failRate}% (${metrics.totalFailed} failed / ${metrics.totalSent + metrics.totalFailed} attempted)`,
      data: { failRate: metrics.failRate, failed: metrics.totalFailed, sent: metrics.totalSent },
    });
  } else if (metrics.failRate >= 10) {
    problems.push({
      type: "high_failure_rate",
      severity: "warning",
      message: `Failure rate at ${metrics.failRate}%`,
      data: { failRate: metrics.failRate, failed: metrics.totalFailed, sent: metrics.totalSent },
    });
  }

  if (metrics.bounceRate >= 10) {
    problems.push({
      type: "high_bounce_rate",
      severity: "critical",
      message: `Bounce rate at ${metrics.bounceRate}% — reputation risk`,
      data: { bounceRate: metrics.bounceRate, bounced: metrics.totalBounced },
    });
  } else if (metrics.bounceRate >= 5) {
    problems.push({
      type: "high_bounce_rate",
      severity: "warning",
      message: `Bounce rate at ${metrics.bounceRate}%`,
      data: { bounceRate: metrics.bounceRate, bounced: metrics.totalBounced },
    });
  }

  for (const provider of metrics.providerHealth) {
    if (provider.failRate >= 50 && (provider.sent + provider.failed) >= 10) {
      problems.push({
        type: "provider_failing",
        severity: "critical",
        message: `Provider ${provider.provider} failing at ${provider.failRate}% (${provider.failed}/${provider.sent + provider.failed})`,
        data: { provider: provider.provider, failRate: provider.failRate, sent: provider.sent, failed: provider.failed },
      });
    }
  }

  if (metrics.activeNodes === 0 && metrics.pausedNodes > 0) {
    problems.push({
      type: "all_nodes_paused",
      severity: "critical",
      message: `All ${metrics.pausedNodes} nodes are paused — no sending capacity`,
      data: { pausedNodes: metrics.pausedNodes },
    });
  }

  return problems;
}

async function reportToBrain(endpoint: string, body: Record<string, unknown>): Promise<{ ok: boolean; status?: number; data?: unknown }> {
  try {
    const res = await fetch(`${BRAIN_URL}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": BRAIN_API_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    // B-AUDIT-2026-05-22: was `.json().catch(() => null)` — Cloudflare 502
    // returning HTML, Brain proxy errors, or any payload-shape change would
    // silently drop the response. Read text first, try JSON, log raw on fail.
    const rawText = await res.text();
    let data: unknown = null;
    if (rawText.length > 0) {
      try { data = JSON.parse(rawText); } catch (e) {
        console.warn(`[BrainBridge] Non-JSON response from ${endpoint} (status=${res.status}, len=${rawText.length}): ${rawText.slice(0, 200)}`);
      }
    }
    return { ok: res.ok, status: res.status, data };
  } catch (error: any) {
    console.warn(`[BrainBridge] Failed to reach Brain at ${endpoint}: ${error.message}`);
    return { ok: false };
  }
}

async function checkBrainStatus(): Promise<{ reachable: boolean; data?: unknown }> {
  try {
    const res = await fetch(`${BRAIN_URL}/api/mailforge-incoming/brain-status`, {
      headers: { "x-api-key": BRAIN_API_KEY },
      signal: AbortSignal.timeout(10000),
    });
    // B-AUDIT-2026-05-22: was silent .catch(()=>null) — see comment above.
    const rawText = await res.text();
    let data: unknown = null;
    if (rawText.length > 0) {
      try { data = JSON.parse(rawText); } catch (e) {
        console.warn(`[BrainBridge] Non-JSON brain-status response (status=${res.status}, len=${rawText.length}): ${rawText.slice(0, 200)}`);
      }
    }
    return { reachable: res.ok, data };
  } catch {
    return { reachable: false };
  }
}

async function pushToGitHub(): Promise<{ success: boolean; message: string }> {
  if (!GITHUB_TOKEN || !GITHUB_REPO) {
    return { success: false, message: "GitHub token or repo not configured" };
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/dispatches`, {
      method: "POST",
      headers: {
        "Authorization": `token ${GITHUB_TOKEN}`,
        "Accept": "application/vnd.github.v3+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        event_type: "brain-bridge-deploy",
        client_payload: {
          trigger: "mailforge-brain-bridge",
          timestamp: new Date().toISOString(),
        },
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.ok || res.status === 204) {
      return { success: true, message: "Dispatch event sent to GitHub" };
    }
    return { success: false, message: `GitHub API returned ${res.status}` };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}

async function runAudit(isScheduled: boolean = true): Promise<typeof lastAuditResult> {
  const startTime = Date.now();
  console.log(`[BrainBridge] ${isScheduled ? "Scheduled" : "Manual"} audit starting...`);

  let metrics: HealthMetrics | null = null;
  let problems: Problem[] = [];
  let brainReachable = false;
  let reportsSent = 0;

  try {
    metrics = await getHealthMetrics();
    problems = detectProblems(metrics);

    console.log(`[BrainBridge] Health: sent=${metrics.totalSent} failed=${metrics.totalFailed} suppressed=${metrics.totalSuppressed} queued=${metrics.totalQueued} stale=${metrics.staleItems} failRate=${metrics.failRate}% | Problems: ${problems.length}`);

    const brainStatus = await checkBrainStatus();
    brainReachable = brainStatus.reachable;

    if (brainReachable) {
      const healthResult = await reportToBrain("/api/mailforge-incoming/health-update", {
        source: "mailforge",
        timestamp: new Date().toISOString(),
        metrics: {
          totalQueued: metrics.totalQueued,
          totalProcessing: metrics.totalProcessing,
          totalSent: metrics.totalSent,
          totalFailed: metrics.totalFailed,
          totalBounced: metrics.totalBounced,
          totalSuppressed: metrics.totalSuppressed,
          staleItems: metrics.staleItems,
          failRate: metrics.failRate,
          bounceRate: metrics.bounceRate,
          activeNodes: metrics.activeNodes,
          pausedNodes: metrics.pausedNodes,
          providerHealth: metrics.providerHealth,
        },
      });

      if (healthResult.ok) {
        reportsSent++;
        console.log(`[BrainBridge] Health update sent to Brain`);
      }

      for (const problem of problems) {
        const reportResult = await reportToBrain("/api/mailforge-incoming/problem-report", {
          source: "mailforge",
          timestamp: new Date().toISOString(),
          problemType: problem.type,
          severity: problem.severity,
          message: problem.message,
          data: problem.data,
        });

        if (reportResult.ok) {
          reportsSent++;
          console.log(`[BrainBridge] Problem reported to Brain: ${problem.type} (${problem.severity})`);
        } else {
          console.warn(`[BrainBridge] Failed to report problem to Brain: ${problem.type} — status ${reportResult.status}`);
        }
      }
    } else {
      console.warn(`[BrainBridge] Brain is unreachable at ${BRAIN_URL} — skipping reports`);
    }
  } catch (error: any) {
    console.error(`[BrainBridge] Audit error: ${error.message}`);
  }

  const elapsed = Date.now() - startTime;
  console.log(`[BrainBridge] Audit complete in ${elapsed}ms — ${problems.length} problems, ${reportsSent} reports sent, brain=${brainReachable ? "reachable" : "unreachable"}`);

  lastAuditResult = {
    timestamp: new Date().toISOString(),
    metrics,
    problems,
    brainReachable,
    reportsSent,
  };

  return lastAuditResult;
}

export function registerBrainBridgeRoutes(app: any) {
  app.post("/api/brain-bridge/run-audit", async (_req: any, res: any) => {
    try {
      const result = await runAudit(false);
      res.json({ success: true, ...result });
    } catch (error: any) {
      console.error("[BrainBridge] Manual audit error:", error);
      res.status(500).json({ error: "Audit failed", message: error.message });
    }
  });

  app.get("/api/brain-bridge/status", async (_req: any, res: any) => {
    try {
      const brainStatus = await checkBrainStatus();
      const metrics = await getHealthMetrics();

      res.json({
        brainUrl: BRAIN_URL,
        brainReachable: brainStatus.reachable,
        brainData: brainStatus.data || null,
        githubRepo: GITHUB_REPO,
        githubConfigured: !!GITHUB_TOKEN,
        auditIntervalMinutes: AUDIT_INTERVAL_MS / 60000,
        lastAudit: lastAuditResult,
        currentMetrics: metrics,
      });
    } catch (error: any) {
      console.error("[BrainBridge] Status error:", error);
      res.status(500).json({ error: "Status check failed", message: error.message });
    }
  });

  app.post("/api/brain-bridge/push-to-ovh", async (_req: any, res: any) => {
    try {
      const result = await pushToGitHub();
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  });

  app.post("/api/brain-bridge/report-to-brain", async (req: any, res: any) => {
    try {
      const { problemType, severity, message, data } = req.body;
      if (!problemType || !message) {
        return res.status(400).json({ error: "problemType and message are required" });
      }

      const result = await reportToBrain("/api/mailforge-incoming/problem-report", {
        source: "mailforge",
        timestamp: new Date().toISOString(),
        problemType,
        severity: severity || "warning",
        message,
        data: data || {},
      });

      res.json({ success: result.ok, brainResponse: result.data });
    } catch (error: any) {
      res.status(500).json({ error: "Report failed", message: error.message });
    }
  });
}

export function startBrainBridge() {
  if (!BRAIN_URL) {
    console.warn("[BrainBridge] BRAIN_URL not set — Brain Bridge disabled");
    return;
  }

  console.log(`[BrainBridge] Starting — auditing every ${AUDIT_INTERVAL_MS / 60000} minutes, reporting to ${BRAIN_URL}`);

  setTimeout(() => runAudit(true), 10000);

  auditInterval = setInterval(() => runAudit(true), AUDIT_INTERVAL_MS);
}

export function stopBrainBridge() {
  if (auditInterval) {
    clearInterval(auditInterval);
    auditInterval = null;
    console.log("[BrainBridge] Stopped");
  }
}

export const brainBridge = {
  start: startBrainBridge,
  stop: stopBrainBridge,
  runAudit,
  getStatus: () => lastAuditResult,
  registerRoutes: registerBrainBridgeRoutes,
};
