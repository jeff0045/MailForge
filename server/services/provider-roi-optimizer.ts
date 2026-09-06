import { storage } from "../storage";
import { pool } from "../db";
import { createLogger } from "../utils/structured-logger";

const slog = createLogger("provider-roi-optimizer");

const AUTO_OPTIMIZE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface ProviderStats {
  providerType: string;
  totalSent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  failed: number;
  openRate: number;
  clickRate: number;
  deliveryRate: number;
  costPer1000: number;
  roiScore: number;
  weight: number;
}

export interface ROIConfig {
  deliverabilityWeight: number;
  openRateWeight: number;
  clickRateWeight: number;
  costWeight: number;
  minWeightFloor: number;
  maxWeightCeiling: number;
  learningPeriodSends: number;
}

const PROVIDER_COSTS_PER_1000: Record<string, number> = {
  smtp: 0.02,
  ses: 0.10,
  mailgun: 0.80,
  sendgrid: 0.80,
};

const DEFAULT_ROI_CONFIG: ROIConfig = {
  deliverabilityWeight: 0.20,
  openRateWeight: 0.45,
  clickRateWeight: 0.25,
  costWeight: 0.10,
  minWeightFloor: 10,
  maxWeightCeiling: 80,
  learningPeriodSends: 500,
};

interface ProviderPerformanceWindow {
  sent: number;
  openCount: number;
  clickCount: number;
  bounceCount: number;
  failCount: number;
  deliveredCount: number;
  lastUpdated: number;
}

const performanceWindows: Map<string, ProviderPerformanceWindow> = new Map();

function getOrCreateWindow(providerType: string): ProviderPerformanceWindow {
  let window = performanceWindows.get(providerType);
  if (!window) {
    window = {
      sent: 0,
      openCount: 0,
      clickCount: 0,
      bounceCount: 0,
      failCount: 0,
      deliveredCount: 0,
      lastUpdated: Date.now(),
    };
    performanceWindows.set(providerType, window);
  }
  return window;
}

export function recordProviderSend(providerType: string): void {
  const w = getOrCreateWindow(providerType);
  w.sent++;
  w.lastUpdated = Date.now();
}

export function recordProviderOpen(providerType: string): void {
  const w = getOrCreateWindow(providerType);
  w.openCount++;
  w.lastUpdated = Date.now();
}

export function recordProviderClick(providerType: string): void {
  const w = getOrCreateWindow(providerType);
  w.clickCount++;
  w.lastUpdated = Date.now();
}

export function recordProviderBounce(providerType: string): void {
  const w = getOrCreateWindow(providerType);
  w.bounceCount++;
  w.lastUpdated = Date.now();
}

export function recordProviderDelivery(providerType: string): void {
  const w = getOrCreateWindow(providerType);
  w.deliveredCount++;
  w.lastUpdated = Date.now();
}

export function recordProviderFail(providerType: string): void {
  const w = getOrCreateWindow(providerType);
  w.failCount++;
  w.lastUpdated = Date.now();
}

function normalizeScore(value: number, min: number, max: number): number {
  if (max === min) return 0.5;
  return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

export function calculateProviderROI(
  providerType: string,
  config: ROIConfig = DEFAULT_ROI_CONFIG
): ProviderStats {
  const w = getOrCreateWindow(providerType);
  const costPer1000 = PROVIDER_COSTS_PER_1000[providerType] || 0.50;

  const totalSent = Math.max(w.sent, 1);
  const deliveryRate = w.sent > 0 ? (w.sent - w.failCount - w.bounceCount) / totalSent : 0.95;
  const openRate = w.sent > 0 ? w.openCount / totalSent : 0;
  const clickRate = w.sent > 0 ? w.clickCount / totalSent : 0;

  const costScore = 1 - normalizeScore(costPer1000, 0.05, 1.0);
  const deliveryScore = normalizeScore(deliveryRate, 0.80, 1.0);
  const openScore = normalizeScore(openRate, 0.0, 0.40);
  const clickScore = normalizeScore(clickRate, 0.0, 0.10);

  const roiScore =
    deliveryScore * config.deliverabilityWeight +
    openScore * config.openRateWeight +
    clickScore * config.clickRateWeight +
    costScore * config.costWeight;

  const weight = Math.round(
    config.minWeightFloor +
    roiScore * (config.maxWeightCeiling - config.minWeightFloor)
  );

  return {
    providerType,
    totalSent: w.sent,
    delivered: w.deliveredCount,
    opened: w.openCount,
    clicked: w.clickCount,
    bounced: w.bounceCount,
    failed: w.failCount,
    openRate: Math.round(openRate * 1000) / 10,
    clickRate: Math.round(clickRate * 1000) / 10,
    deliveryRate: Math.round(deliveryRate * 1000) / 10,
    costPer1000,
    roiScore: Math.round(roiScore * 1000) / 1000,
    weight,
  };
}

type WeightVector = { ses: number; mailgun: number; smtp: number; sendgrid: number };
let cachedWeights: WeightVector | null = null;
let cachedWeightsAt = 0;
let cachedConfigKey = "";
let lastLoggedWeightsKey = "";
const WEIGHTS_CACHE_TTL_MS = 60_000;

export function getOptimalProviderWeights(
  config: ROIConfig = DEFAULT_ROI_CONFIG
): { ses: number; mailgun: number; smtp: number; sendgrid: number } {
  const configKey = JSON.stringify(config);
  const now = Date.now();
  if (cachedWeights && configKey === cachedConfigKey && (now - cachedWeightsAt) < WEIGHTS_CACHE_TTL_MS) {
    return cachedWeights;
  }
  const providers = ["ses", "mailgun", "smtp", "sendgrid"];
  const stats = providers.map(p => calculateProviderROI(p, config));

  const smtpStats = stats.find(s => s.providerType === "smtp");
  const sesStats = stats.find(s => s.providerType === "ses");
  const mgStats = stats.find(s => s.providerType === "mailgun");

  const weights: Record<string, number> = {};
  for (const s of stats) {
    weights[s.providerType] = s.weight;
  }

  if (smtpStats && smtpStats.totalSent >= config.learningPeriodSends) {
    const smtpOpen = smtpStats.openRate;
    const smtpClick = smtpStats.clickRate;

    if (sesStats && sesStats.totalSent >= config.learningPeriodSends) {
      if (smtpOpen >= sesStats.openRate * 0.95 && smtpClick >= sesStats.clickRate * 0.90) {
        weights.smtp = Math.max(weights.smtp, weights.ses + 10);
        slog.info("performance_parity_boost", {
          provider: "smtp_over_ses",
          smtpOpen, sesOpen: sesStats.openRate,
          smtpClick, sesClick: sesStats.clickRate,
          reason: "SMTP matches/exceeds SES engagement — shifting traffic to lower cost",
        });
      } else if (smtpOpen < sesStats.openRate * 0.85) {
        weights.ses = Math.max(weights.ses, weights.smtp);
        slog.warn("performance_protection", {
          provider: "ses_protected",
          smtpOpen, sesOpen: sesStats.openRate,
          reason: "SMTP engagement below SES — protecting SES traffic share",
        });
      }
    }

    if (mgStats && mgStats.totalSent >= config.learningPeriodSends) {
      if (smtpOpen >= mgStats.openRate * 0.95 && smtpClick >= mgStats.clickRate * 0.90) {
        weights.smtp = Math.max(weights.smtp, weights.mailgun + 10);
        slog.info("performance_parity_boost", {
          provider: "smtp_over_mailgun",
          smtpOpen, mgOpen: mgStats.openRate,
          smtpClick, mgClick: mgStats.clickRate,
          reason: "SMTP matches/exceeds Mailgun engagement — shifting traffic to lower cost",
        });
      } else if (smtpOpen < mgStats.openRate * 0.85) {
        weights.mailgun = Math.max(weights.mailgun, weights.smtp);
        slog.warn("performance_protection", {
          provider: "mailgun_protected",
          smtpOpen, mgOpen: mgStats.openRate,
          reason: "SMTP engagement below Mailgun — protecting Mailgun traffic share",
        });
      }
    }
  }

  for (const key of Object.keys(weights)) {
    weights[key] = Math.max(config.minWeightFloor, Math.min(config.maxWeightCeiling, weights[key]));
  }

  const finalWeights: WeightVector = {
    ses: weights.ses || config.minWeightFloor,
    mailgun: weights.mailgun || config.minWeightFloor,
    smtp: weights.smtp || config.minWeightFloor,
    sendgrid: weights.sendgrid || config.minWeightFloor,
  };

  const weightsKey = `${finalWeights.ses}|${finalWeights.mailgun}|${finalWeights.smtp}|${finalWeights.sendgrid}`;
  if (weightsKey !== lastLoggedWeightsKey) {
    slog.info("roi_weights_calculated", {
      ses: finalWeights.ses,
      mailgun: finalWeights.mailgun,
      smtp: finalWeights.smtp,
      weights_detail: stats.map(s => ({
        provider: s.providerType,
        sent: s.totalSent,
        openRate: s.openRate,
        clickRate: s.clickRate,
        deliveryRate: s.deliveryRate,
        costPer1000: s.costPer1000,
        roiScore: s.roiScore,
        weight: finalWeights[s.providerType as keyof WeightVector],
      })),
    });
    lastLoggedWeightsKey = weightsKey;
  }

  cachedWeights = finalWeights;
  cachedWeightsAt = now;
  cachedConfigKey = configKey;
  return finalWeights;
}

export function getAllProviderStats(config: ROIConfig = DEFAULT_ROI_CONFIG): ProviderStats[] {
  const providers = ["ses", "mailgun", "smtp", "sendgrid"];
  return providers.filter(p => {
    const w = performanceWindows.get(p);
    return w && w.sent > 0;
  }).map(p => calculateProviderROI(p, config));
  
}

export function getROIConfig(): ROIConfig {
  return { ...DEFAULT_ROI_CONFIG };
}

export function getProviderCosts(): Record<string, number> {
  return { ...PROVIDER_COSTS_PER_1000 };
}

export function updateProviderCost(providerType: string, costPer1000: number): void {
  PROVIDER_COSTS_PER_1000[providerType] = costPer1000;
  slog.info("provider_cost_updated", { providerType, costPer1000 });
}

export async function syncFromDatabase(): Promise<void> {
  try {
    const sendResult = await pool.query(`
      SELECT 
        n.type as provider_type,
        COUNT(*) as sent_count,
        COUNT(CASE WHEN sq.status = 'failed' THEN 1 END) as fail_count
      FROM send_queue sq
      JOIN nodes n ON sq.node_id = n.id
      WHERE sq.sent_at > NOW() - INTERVAL '14 days' AND sq.node_id IS NOT NULL
      GROUP BY n.type
    `);

    const deliveryResult = await pool.query(`
      SELECT 
        COALESCE(e.provider, n.type) as provider_type,
        COUNT(CASE WHEN e.event_type = 'delivered' THEN 1 END) as delivered_count,
        COUNT(CASE WHEN e.event_type = 'bounced' THEN 1 END) as bounce_count
      FROM events e
      LEFT JOIN nodes n ON e.node_id = n.id
      WHERE e.timestamp > NOW() - INTERVAL '14 days'
        AND e.event_type IN ('delivered', 'bounced')
        AND COALESCE(e.provider, n.type) IS NOT NULL
      GROUP BY COALESCE(e.provider, n.type)
    `);

    const engagementResult = await pool.query(`
      WITH send_nodes AS (
        SELECT DISTINCT ON (contact_id, campaign_id)
          contact_id, campaign_id, node_id
        FROM send_queue
        WHERE sent_at > NOW() - INTERVAL '14 days' AND node_id IS NOT NULL
        ORDER BY contact_id, campaign_id, sent_at DESC
      )
      SELECT
        n.type as provider_type,
        COUNT(DISTINCT CASE WHEN e.event_type = 'opened' THEN (e.contact_id::text || '-' || e.campaign_id::text) END) as open_count,
        COUNT(DISTINCT CASE WHEN e.event_type = 'clicked' THEN (e.contact_id::text || '-' || e.campaign_id::text) END) as click_count
      FROM events e
      JOIN send_nodes sn ON sn.contact_id = e.contact_id AND sn.campaign_id = e.campaign_id
      JOIN nodes n ON sn.node_id = n.id
      WHERE e.timestamp > NOW() - INTERVAL '14 days'
        AND e.event_type IN ('opened', 'clicked')
      GROUP BY n.type
    `);

    for (const provType of ["smtp", "ses", "mailgun", "sendgrid"]) {
      const w = getOrCreateWindow(provType);
      w.sent = 0; w.deliveredCount = 0; w.openCount = 0;
      w.clickCount = 0; w.bounceCount = 0; w.failCount = 0;
    }

    for (const row of sendResult.rows) {
      if (!row.provider_type) continue;
      const w = getOrCreateWindow(row.provider_type);
      w.sent = parseInt(row.sent_count) || 0;
      w.failCount = parseInt(row.fail_count) || 0;
    }

    for (const row of deliveryResult.rows) {
      if (!row.provider_type) continue;
      const w = getOrCreateWindow(row.provider_type);
      w.deliveredCount = parseInt(row.delivered_count) || 0;
      w.bounceCount = parseInt(row.bounce_count) || 0;
    }

    for (const row of engagementResult.rows) {
      if (!row.provider_type) continue;
      const w = getOrCreateWindow(row.provider_type);
      w.openCount = parseInt(row.open_count) || 0;
      w.clickCount = parseInt(row.click_count) || 0;
    }

    for (const [provType, w] of performanceWindows) {
      w.lastUpdated = Date.now();
    }

    slog.info("roi_db_sync_complete", {
      providers: Array.from(performanceWindows.entries()).map(([k, v]) => ({
        type: k,
        sent: v.sent,
        delivered: v.deliveredCount,
        opens: v.openCount,
        clicks: v.clickCount,
        bounces: v.bounceCount,
        openRate: v.sent > 0 ? `${(v.openCount / v.sent * 100).toFixed(1)}%` : "0%",
        clickRate: v.sent > 0 ? `${(v.clickCount / v.sent * 100).toFixed(1)}%` : "0%",
      })),
    });
  } catch (err) {
    slog.error("roi_db_sync_error", { error: err instanceof Error ? err.message : String(err) });
  }
}

let autoOptimizeTimer: ReturnType<typeof setInterval> | null = null;
let lastAutoOptimize: Date | null = null;
let lastAutoWeights: Record<string, number> | null = null;

export async function runAutoOptimization(): Promise<{
  weights: { ses: number; mailgun: number; smtp: number; sendgrid: number };
  campaignsUpdated: number;
  providerStats: Array<{ type: string; sent: number; openRate: string; weight: number }>;
}> {
  await syncFromDatabase();

  const weights = getOptimalProviderWeights();
  lastAutoWeights = { ...weights };
  lastAutoOptimize = new Date();

  const allCampaigns = await storage.getCampaigns();
  const activeCampaigns = allCampaigns.filter(
    c => c.status === "sending" || c.status === "active" || c.status === "scheduled"
  );

  let updated = 0;
  for (const campaign of activeCampaigns) {
    await storage.updateCampaign(campaign.id, {
      providerWeights: weights,
      routingStrategy: "weighted",
    });
    updated++;
  }

  const stats = getAllProviderStats();
  const providerStats = stats.map(s => ({
    type: s.providerType,
    sent: s.totalSent,
    openRate: `${s.openRate}%`,
    weight: s.weight,
  }));

  console.log(`[ROI-Optimizer] Auto-optimization applied: SMTP=${weights.smtp} SES=${weights.ses} MG=${weights.mailgun} — ${updated} campaigns updated`);
  for (const s of providerStats) {
    console.log(`[ROI-Optimizer]   ${s.type}: sent=${s.sent}, openRate=${s.openRate}, weight=${s.weight}`);
  }

  slog.info("auto_optimization_applied", {
    weights,
    campaignsUpdated: updated,
    providerStats,
    nextRunIn: `${AUTO_OPTIMIZE_INTERVAL_MS / 3600000}h`,
  });

  return { weights, campaignsUpdated: updated, providerStats };
}

export function startAutoOptimization(): void {
  if (autoOptimizeTimer) return;

  console.log(`[ROI-Optimizer] Auto-optimization engine started — runs every ${AUTO_OPTIMIZE_INTERVAL_MS / 3600000}h, first run in 30s`);
  slog.info("auto_optimization_started", {
    intervalHours: AUTO_OPTIMIZE_INTERVAL_MS / 3600000,
  });

  setTimeout(async () => {
    try {
      await runAutoOptimization();
    } catch (err) {
      slog.error("auto_optimization_initial_error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, 30000);

  autoOptimizeTimer = setInterval(async () => {
    try {
      await runAutoOptimization();
    } catch (err) {
      slog.error("auto_optimization_cycle_error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, AUTO_OPTIMIZE_INTERVAL_MS);
}

export function stopAutoOptimization(): void {
  if (autoOptimizeTimer) {
    clearInterval(autoOptimizeTimer);
    autoOptimizeTimer = null;
    slog.info("auto_optimization_stopped");
  }
}

export function getAutoOptimizationStatus(): {
  running: boolean;
  lastRun: string | null;
  lastWeights: Record<string, number> | null;
  intervalHours: number;
} {
  return {
    running: autoOptimizeTimer !== null,
    lastRun: lastAutoOptimize?.toISOString() || null,
    lastWeights: lastAutoWeights,
    intervalHours: AUTO_OPTIMIZE_INTERVAL_MS / 3600000,
  };
}

export function getROIDashboard(): {
  providers: ProviderStats[];
  optimalWeights: { ses: number; mailgun: number; smtp: number; sendgrid: number };
  config: ROIConfig;
  costs: Record<string, number>;
  formula: string;
  strategy: string;
} {
  const config = DEFAULT_ROI_CONFIG;
  return {
    providers: getAllProviderStats(config),
    optimalWeights: getOptimalProviderWeights(config),
    config,
    costs: getProviderCosts(),
    formula: `ROI Score = (Delivery Rate × ${config.deliverabilityWeight}) + (Open Rate × ${config.openRateWeight}) + (Click Rate × ${config.clickRateWeight}) + (Cost Efficiency × ${config.costWeight})`,
    strategy: "Results-first: SMTP gets traffic boost only when engagement >= API providers. Cost savings never override engagement quality. Performance parity threshold: SMTP open rate must be >= 95% of API provider, click rate >= 90%.",
  };
}
