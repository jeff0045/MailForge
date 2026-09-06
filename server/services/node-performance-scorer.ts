import { pool } from "../db";
import { createLogger } from "../utils/structured-logger";

const slog = createLogger("node-performance-scorer");

export interface NodePerformanceScore {
  nodeId: number;
  nodeName: string;
  nodeType: string;
  totalSent: number;
  opens: number;
  clicks: number;
  bounces: number;
  delivered: number;
  openRate: number;
  clickRate: number;
  deliveryRate: number;
  performanceWeight: number;
  tier: "top" | "mid" | "weak" | "new";
  lastSyncedAt: number;
}

const nodeScores: Map<number, NodePerformanceScore> = new Map();
let lastSyncAt = 0;
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
const MIN_SENDS_FOR_SCORING = 500;

const BASE_WEIGHT = 10;
const TOP_MULTIPLIER = 2.0;
const MID_MULTIPLIER = 1.0;
const WEAK_MULTIPLIER = 0.4;

export function getNodePerformanceWeight(nodeId: number): number {
  const score = nodeScores.get(nodeId);
  if (!score) return BASE_WEIGHT;
  return score.performanceWeight;
}

export function getNodePerformanceScore(nodeId: number): NodePerformanceScore | null {
  return nodeScores.get(nodeId) || null;
}

export function getAllNodeScores(): NodePerformanceScore[] {
  return Array.from(nodeScores.values()).sort((a, b) => b.performanceWeight - a.performanceWeight);
}

function classifyNode(
  openRate: number,
  clickRate: number,
  avgOpenRate: number,
  avgClickRate: number,
  totalSent: number
): { tier: "top" | "mid" | "weak" | "new"; multiplier: number } {
  if (totalSent < MIN_SENDS_FOR_SCORING) {
    return { tier: "new", multiplier: 1.0 };
  }

  const openRatio = avgOpenRate > 0 ? openRate / avgOpenRate : 1;
  const clickRatio = avgClickRate > 0 ? clickRate / avgClickRate : 1;
  const combinedRatio = openRatio * 0.6 + clickRatio * 0.4;

  if (combinedRatio >= 1.1) {
    return { tier: "top", multiplier: TOP_MULTIPLIER };
  } else if (combinedRatio >= 0.85) {
    return { tier: "mid", multiplier: MID_MULTIPLIER };
  } else {
    return { tier: "weak", multiplier: WEAK_MULTIPLIER };
  }
}

export async function syncNodePerformance(): Promise<void> {
  try {
    const result = await pool.query(`
      SELECT 
        n.id as node_id, 
        n.name as node_name, 
        n.type as node_type,
        COALESCE(sq.total, 0) as total_sent,
        COALESCE(ev.opens, 0) as opens,
        COALESCE(ev.clicks, 0) as clicks,
        COALESCE(ev.bounces, 0) as bounces,
        COALESCE(ev.delivered, 0) as delivered
      FROM nodes n
      LEFT JOIN (
        SELECT node_id, COUNT(*) as total 
        FROM send_queue 
        WHERE sent_at > NOW() - INTERVAL '7 days' AND node_id IS NOT NULL
        GROUP BY node_id
      ) sq ON sq.node_id = n.id
      LEFT JOIN (
        SELECT node_id,
          COUNT(CASE WHEN event_type = 'opened' THEN 1 END) as opens,
          COUNT(CASE WHEN event_type = 'clicked' THEN 1 END) as clicks,
          COUNT(CASE WHEN event_type = 'bounced' THEN 1 END) as bounces,
          COUNT(CASE WHEN event_type = 'delivered' THEN 1 END) as delivered
        FROM events
        WHERE node_id IS NOT NULL AND timestamp > NOW() - INTERVAL '7 days'
        GROUP BY node_id
      ) ev ON ev.node_id = n.id
      WHERE n.status IN ('active', 'warmup')
      ORDER BY total_sent DESC
    `);

    if (result.rows.length === 0) return;

    const scorableNodes = result.rows.filter(
      (r: any) => parseInt(r.total_sent) >= MIN_SENDS_FOR_SCORING
    );

    let avgOpenRate = 0;
    let avgClickRate = 0;

    if (scorableNodes.length > 0) {
      const totalSentAll = scorableNodes.reduce((s: number, r: any) => s + parseInt(r.total_sent), 0);
      const totalOpensAll = scorableNodes.reduce((s: number, r: any) => s + parseInt(r.opens), 0);
      const totalClicksAll = scorableNodes.reduce((s: number, r: any) => s + parseInt(r.clicks), 0);
      avgOpenRate = totalSentAll > 0 ? (totalOpensAll / totalSentAll) * 100 : 0;
      avgClickRate = totalSentAll > 0 ? (totalClicksAll / totalSentAll) * 100 : 0;
    }

    for (const row of result.rows) {
      const nodeId = parseInt(row.node_id);
      const totalSent = parseInt(row.total_sent);
      const opens = parseInt(row.opens);
      const clicks = parseInt(row.clicks);
      const bounces = parseInt(row.bounces);
      const delivered = parseInt(row.delivered);

      const openRate = totalSent > 0 ? (opens / totalSent) * 100 : 0;
      const clickRate = totalSent > 0 ? (clicks / totalSent) * 100 : 0;
      const deliveryRate = totalSent > 0 ? (delivered / totalSent) * 100 : 0;

      const { tier, multiplier } = classifyNode(openRate, clickRate, avgOpenRate, avgClickRate, totalSent);
      const performanceWeight = Math.round(BASE_WEIGHT * multiplier);

      const score: NodePerformanceScore = {
        nodeId,
        nodeName: row.node_name,
        nodeType: row.node_type,
        totalSent,
        opens,
        clicks,
        bounces,
        delivered,
        openRate: Math.round(openRate * 100) / 100,
        clickRate: Math.round(clickRate * 100) / 100,
        deliveryRate: Math.round(deliveryRate * 100) / 100,
        performanceWeight,
        tier,
        lastSyncedAt: Date.now(),
      };

      nodeScores.set(nodeId, score);
    }

    lastSyncAt = Date.now();

    const summary = Array.from(nodeScores.values())
      .sort((a, b) => b.performanceWeight - a.performanceWeight)
      .map(s => ({
        node: s.nodeName,
        tier: s.tier,
        weight: s.performanceWeight,
        openRate: `${s.openRate}%`,
        clickRate: `${s.clickRate}%`,
        sent7d: s.totalSent,
      }));

    slog.info("node_performance_sync_complete", {
      nodesScored: nodeScores.size,
      avgOpenRate: `${avgOpenRate.toFixed(2)}%`,
      avgClickRate: `${avgClickRate.toFixed(2)}%`,
      topNodes: summary.filter(s => s.tier === "top").length,
      midNodes: summary.filter(s => s.tier === "mid").length,
      weakNodes: summary.filter(s => s.tier === "weak").length,
      newNodes: summary.filter(s => s.tier === "new").length,
      scores: summary,
    });

    console.log(`[Node-Perf] Performance sync: ${summary.filter(s => s.tier === "top").length} top, ${summary.filter(s => s.tier === "mid").length} mid, ${summary.filter(s => s.tier === "weak").length} weak, ${summary.filter(s => s.tier === "new").length} new`);
    for (const s of summary) {
      console.log(`[Node-Perf]   ${s.node}: tier=${s.tier} weight=${s.weight} open=${s.openRate} click=${s.clickRate} sent7d=${s.sent7d}`);
    }
  } catch (err) {
    slog.error("node_performance_sync_error", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function ensureSynced(): Promise<void> {
  if (Date.now() - lastSyncAt > SYNC_INTERVAL_MS) {
    await syncNodePerformance();
  }
}

let perfSyncTimer: ReturnType<typeof setInterval> | null = null;

export function startNodePerformanceScorer(): void {
  if (perfSyncTimer) return;

  console.log("[Node-Perf] Node performance scorer started — syncs every 30min, first run in 15s");

  setTimeout(async () => {
    try {
      await syncNodePerformance();
    } catch (err) {
      slog.error("initial_sync_error", { error: err instanceof Error ? err.message : String(err) });
    }
  }, 15000);

  perfSyncTimer = setInterval(async () => {
    try {
      await syncNodePerformance();
    } catch (err) {
      slog.error("periodic_sync_error", { error: err instanceof Error ? err.message : String(err) });
    }
  }, SYNC_INTERVAL_MS);
}

export function stopNodePerformanceScorer(): void {
  if (perfSyncTimer) {
    clearInterval(perfSyncTimer);
    perfSyncTimer = null;
  }
}
