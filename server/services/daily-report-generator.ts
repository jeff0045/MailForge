import { storage } from "../storage";
import { db } from "../db";
import { sendQueue, events, nodes, sendingDomains, campaigns, brands, dailyReports } from "@shared/schema";
import { eq, and, gte, lt, sql, count } from "drizzle-orm";

interface BrandMetrics {
  brandId: number;
  brandName: string;
  sent: number;
  delivered: number;
  bounced: number;
  opened: number;
  clicked: number;
  suppressed: number;
  openRate: number;
  clickRate: number;
  bounceRate: number;
}

interface IspMetrics {
  isp: string;
  sent: number;
  bounced: number;
  opened: number;
  clicked: number;
  openRate: number;
  bounceRate: number;
}

interface NodeMetrics {
  nodeId: number;
  nodeName: string;
  sent: number;
  bounced: number;
  opened: number;
  warmupDay: number;
  status: string;
}

function getIspFromEmail(email: string): string {
  const domain = email.split("@")[1]?.toLowerCase() || "";
  if (["gmail.com", "googlemail.com"].includes(domain)) return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com", "outlook.de", "outlook.fr", "outlook.co.uk", "outlook.com.br"].includes(domain)) return "outlook";
  if (["yahoo.com", "yahoo.com.br", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "ymail.com", "rocketmail.com"].includes(domain)) return "yahoo";
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud";
  if (["gmx.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch", "web.de"].includes(domain)) return "gmx";
  if (["aol.com", "aol.co.uk"].includes(domain)) return "aol";
  if (["uol.com.br", "bol.com.br"].includes(domain)) return "uol";
  if (["protonmail.com", "proton.me", "pm.me"].includes(domain)) return "proton";
  return "other";
}

function generateRecommendations(metrics: {
  totalSent: number;
  totalBounced: number;
  totalOpened: number;
  totalClicked: number;
  totalSuppressed: number;
  bounceRate: number;
  openRate: number;
  clickRate: number;
  byBrand: BrandMetrics[];
  byIsp: IspMetrics[];
  byNode: NodeMetrics[];
}): string {
  const recommendations: string[] = [];
  const healthIssues: string[] = [];
  const positives: string[] = [];

  if (metrics.totalSent === 0) {
    return "No emails sent today. Check Brain→MailForge integration and queue status.";
  }

  if (metrics.bounceRate > 5) {
    healthIssues.push(`HIGH BOUNCE RATE: ${metrics.bounceRate.toFixed(1)}% (target: <2%). Review contact list quality and run suppression audit.`);
  } else if (metrics.bounceRate > 2) {
    recommendations.push(`Bounce rate at ${metrics.bounceRate.toFixed(1)}% — approaching warning threshold (2%). Monitor closely.`);
  } else {
    positives.push(`Bounce rate excellent at ${metrics.bounceRate.toFixed(1)}%.`);
  }

  if (metrics.openRate > 25) {
    positives.push(`Open rate strong at ${metrics.openRate.toFixed(1)}%.`);
  } else if (metrics.openRate > 15) {
    recommendations.push(`Open rate at ${metrics.openRate.toFixed(1)}% — acceptable but could improve with better subject lines and send-time optimization.`);
  } else if (metrics.openRate > 0) {
    healthIssues.push(`LOW OPEN RATE: ${metrics.openRate.toFixed(1)}% (target: >20%). Check inbox placement, subject lines, and sender reputation.`);
  }

  if (metrics.clickRate > 3) {
    positives.push(`Click rate strong at ${metrics.clickRate.toFixed(1)}%.`);
  } else if (metrics.clickRate > 1) {
    recommendations.push(`Click rate at ${metrics.clickRate.toFixed(1)}% — test CTA placement and landing page relevance.`);
  }

  const suppressionRate = metrics.totalSent > 0 ? (metrics.totalSuppressed / (metrics.totalSent + metrics.totalSuppressed)) * 100 : 0;
  if (suppressionRate > 30) {
    healthIssues.push(`HIGH SUPPRESSION RATE: ${suppressionRate.toFixed(1)}% of attempted sends were suppressed. Contact list needs urgent cleaning.`);
  } else if (suppressionRate > 15) {
    recommendations.push(`Suppression rate at ${suppressionRate.toFixed(1)}% — consider removing stale contacts from Brain's lists.`);
  }

  for (const brand of metrics.byBrand) {
    if (brand.bounceRate > 10) {
      healthIssues.push(`${brand.brandName}: ${brand.bounceRate.toFixed(1)}% bounce rate — critical. Pause sending and clean contact list.`);
    }
    if (brand.openRate < 10 && brand.sent > 50) {
      recommendations.push(`${brand.brandName}: ${brand.openRate.toFixed(1)}% open rate on ${brand.sent} sends — test subject lines or re-engage list.`);
    }
  }

  for (const isp of metrics.byIsp) {
    if (isp.bounceRate > 10 && isp.sent > 20) {
      healthIssues.push(`${isp.isp.toUpperCase()}: ${isp.bounceRate.toFixed(1)}% bounce rate — possible blocklist or reputation issue.`);
    }
    if (isp.openRate < 5 && isp.sent > 50) {
      recommendations.push(`${isp.isp.toUpperCase()}: ${isp.openRate.toFixed(1)}% open rate — emails may be going to spam folder.`);
    }
  }

  const warmupNodes = metrics.byNode.filter(n => n.warmupDay > 0 && n.warmupDay <= 14);
  if (warmupNodes.length > 0) {
    const warmupSummary = warmupNodes.map(n => `${n.nodeName} (Day ${n.warmupDay}): ${n.sent} sent`).join(", ");
    recommendations.push(`WARMUP PROGRESS: ${warmupSummary}`);
  }

  const sections: string[] = [];
  if (positives.length > 0) {
    sections.push("STRENGTHS:\n" + positives.map(p => `  + ${p}`).join("\n"));
  }
  if (healthIssues.length > 0) {
    sections.push("CRITICAL ISSUES:\n" + healthIssues.map(h => `  ! ${h}`).join("\n"));
  }
  if (recommendations.length > 0) {
    sections.push("RECOMMENDATIONS:\n" + recommendations.map(r => `  > ${r}`).join("\n"));
  }

  return sections.join("\n\n");
}

function calculateHealthScore(metrics: {
  bounceRate: number;
  openRate: number;
  clickRate: number;
  suppressionRate: number;
  totalSent: number;
}): number {
  if (metrics.totalSent === 0) return 0;

  let score = 100;

  if (metrics.bounceRate > 5) score -= 30;
  else if (metrics.bounceRate > 2) score -= 15;
  else if (metrics.bounceRate > 1) score -= 5;

  if (metrics.openRate < 10) score -= 25;
  else if (metrics.openRate < 15) score -= 15;
  else if (metrics.openRate < 20) score -= 5;
  else if (metrics.openRate > 30) score += 5;

  if (metrics.clickRate < 0.5) score -= 10;
  else if (metrics.clickRate > 3) score += 5;

  if (metrics.suppressionRate > 30) score -= 20;
  else if (metrics.suppressionRate > 15) score -= 10;

  return Math.max(0, Math.min(100, score));
}

export async function generateDailyReport(reportDate?: Date): Promise<void> {
  const date = reportDate || new Date();
  const dayStart = new Date(date);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);

  console.log(`[DailyReport] Generating report for ${dayStart.toISOString().split('T')[0]}...`);

  try {
    const queueStats = await db.select({
      status: sendQueue.status,
      cnt: sql<number>`count(*)::int`,
    }).from(sendQueue)
      .where(and(
        gte(sendQueue.createdAt, dayStart),
        lt(sendQueue.createdAt, dayEnd)
      ))
      .groupBy(sendQueue.status);

    const statusMap: Record<string, number> = {};
    for (const row of queueStats) {
      statusMap[row.status] = row.cnt;
    }

    const totalSent = (statusMap["sent"] || 0) + (statusMap["delivered"] || 0);
    const totalFailed = statusMap["failed"] || 0;

    const eventStats = await db.select({
      eventType: events.eventType,
      cnt: sql<number>`count(*)::int`,
    }).from(events)
      .where(and(
        gte(events.timestamp, dayStart),
        lt(events.timestamp, dayEnd)
      ))
      .groupBy(events.eventType);

    const eventMap: Record<string, number> = {};
    for (const row of eventStats) {
      eventMap[row.eventType] = row.cnt;
    }

    const botOpenResult = await db.select({
      cnt: sql<number>`count(*)::int`,
    }).from(events)
      .where(and(
        gte(events.timestamp, dayStart),
        lt(events.timestamp, dayEnd),
        eq(events.eventType, "opened"),
        sql`(${events.meta}->>'isBot')::text = 'true'`
      ));
    const botOpens = botOpenResult[0]?.cnt || 0;
    const totalOpened = Math.max(0, (eventMap["opened"] || 0) - botOpens);
    const totalClicked = eventMap["clicked"] || 0;

    const suppressedCount = await db.select({
      cnt: sql<number>`count(*)::int`,
    }).from(sendQueue)
      .where(and(
        gte(sendQueue.createdAt, dayStart),
        lt(sendQueue.createdAt, dayEnd),
        eq(sendQueue.status, "failed"),
        sql`${sendQueue.error} LIKE '%suppressed%'`
      ));

    const totalSuppressed = suppressedCount[0]?.cnt || 0;
    const totalBounced = eventMap["bounced"] || 0;
    const totalDelivered = totalSent;

    const openRate = totalSent > 0 ? (totalOpened / totalSent) * 100 : 0;
    const clickRate = totalSent > 0 ? (totalClicked / totalSent) * 100 : 0;
    const bounceRate = (totalSent + totalBounced) > 0 ? (totalBounced / (totalSent + totalBounced)) * 100 : 0;
    const suppressionRate = (totalSent + totalSuppressed) > 0 ? (totalSuppressed / (totalSent + totalSuppressed)) * 100 : 0;

    const brandStats = await db.select({
      brandId: brands.id,
      brandName: brands.name,
      sent: sql<number>`SUM(CASE WHEN ${sendQueue.status} IN ('sent','delivered') THEN 1 ELSE 0 END)::int`,
      failed: sql<number>`SUM(CASE WHEN ${sendQueue.status} = 'failed' THEN 1 ELSE 0 END)::int`,
      suppressed: sql<number>`SUM(CASE WHEN ${sendQueue.status} = 'failed' AND ${sendQueue.error} LIKE '%suppressed%' THEN 1 ELSE 0 END)::int`,
    }).from(sendQueue)
      .innerJoin(campaigns, eq(sendQueue.campaignId, campaigns.id))
      .innerJoin(brands, eq(campaigns.brandId, brands.id))
      .where(and(
        gte(sendQueue.createdAt, dayStart),
        lt(sendQueue.createdAt, dayEnd)
      ))
      .groupBy(brands.id, brands.name);

    const brandOpenStats = await db.select({
      brandId: brands.id,
      opened: sql<number>`SUM(CASE WHEN ${events.eventType} = 'opened' AND (${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true') THEN 1 ELSE 0 END)::int`,
      clicked: sql<number>`SUM(CASE WHEN ${events.eventType} = 'clicked' THEN 1 ELSE 0 END)::int`,
    }).from(events)
      .innerJoin(campaigns, eq(events.campaignId, campaigns.id))
      .innerJoin(brands, eq(campaigns.brandId, brands.id))
      .where(and(
        gte(events.timestamp, dayStart),
        lt(events.timestamp, dayEnd),
        sql`${events.eventType} IN ('opened', 'clicked')`
      ))
      .groupBy(brands.id);

    const openStatsMap: Record<number, { opened: number; clicked: number }> = {};
    for (const row of brandOpenStats) {
      openStatsMap[row.brandId] = { opened: row.opened, clicked: row.clicked };
    }

    const byBrand: BrandMetrics[] = brandStats.map(b => {
      const sent = b.sent || 0;
      const bounced = (b.failed || 0) - (b.suppressed || 0);
      const opens = openStatsMap[b.brandId]?.opened || 0;
      const clicks = openStatsMap[b.brandId]?.clicked || 0;
      return {
        brandId: b.brandId,
        brandName: b.brandName,
        sent,
        delivered: sent,
        bounced: Math.max(0, bounced),
        opened: opens,
        clicked: clicks,
        suppressed: b.suppressed || 0,
        openRate: sent > 0 ? (opens / sent) * 100 : 0,
        clickRate: sent > 0 ? (clicks / sent) * 100 : 0,
        bounceRate: sent > 0 ? (Math.max(0, bounced) / sent) * 100 : 0,
      };
    });

    const ispData = await db.select({
      brainPayload: sendQueue.brainPayload,
      status: sendQueue.status,
      error: sendQueue.error,
    }).from(sendQueue)
      .where(and(
        gte(sendQueue.createdAt, dayStart),
        lt(sendQueue.createdAt, dayEnd),
        eq(sendQueue.source, "brain_api")
      ));

    const ispMetricsMap: Record<string, { sent: number; bounced: number; suppressed: number }> = {};
    for (const row of ispData) {
      const payload = row.brainPayload as any;
      const email = payload?.recipientEmail || "";
      const isp = getIspFromEmail(email);
      if (!ispMetricsMap[isp]) ispMetricsMap[isp] = { sent: 0, bounced: 0, suppressed: 0 };
      if (row.status === "sent" || row.status === "delivered") ispMetricsMap[isp].sent++;
      else if (row.status === "failed" && row.error?.includes("suppressed")) ispMetricsMap[isp].suppressed++;
      else if (row.status === "failed") ispMetricsMap[isp].bounced++;
    }

    const ispOpenData = await db.select({
      contactId: events.contactId,
      eventType: events.eventType,
    }).from(events)
      .where(and(
        gte(events.timestamp, dayStart),
        lt(events.timestamp, dayEnd),
        sql`${events.eventType} IN ('opened', 'clicked')`
      ));

    const byIsp: IspMetrics[] = Object.entries(ispMetricsMap).map(([isp, data]) => ({
      isp,
      sent: data.sent,
      bounced: data.bounced,
      opened: 0,
      clicked: 0,
      openRate: 0,
      bounceRate: data.sent > 0 ? (data.bounced / data.sent) * 100 : 0,
    }));

    const nodeStats = await db.select({
      nodeId: sendQueue.nodeId,
      nodeName: nodes.name,
      warmupDay: nodes.warmupDay,
      nodeStatus: nodes.status,
      sent: sql<number>`SUM(CASE WHEN ${sendQueue.status} IN ('sent','delivered') THEN 1 ELSE 0 END)::int`,
      bounced: sql<number>`SUM(CASE WHEN ${sendQueue.status} = 'failed' AND ${sendQueue.error} NOT LIKE '%suppressed%' THEN 1 ELSE 0 END)::int`,
    }).from(sendQueue)
      .innerJoin(nodes, eq(sendQueue.nodeId, nodes.id))
      .where(and(
        gte(sendQueue.createdAt, dayStart),
        lt(sendQueue.createdAt, dayEnd),
        sql`${sendQueue.nodeId} IS NOT NULL`
      ))
      .groupBy(sendQueue.nodeId, nodes.name, nodes.warmupDay, nodes.status);

    const byNode: NodeMetrics[] = nodeStats.map(n => ({
      nodeId: n.nodeId!,
      nodeName: n.nodeName,
      sent: n.sent || 0,
      bounced: n.bounced || 0,
      opened: 0,
      warmupDay: n.warmupDay || 0,
      status: n.nodeStatus,
    }));

    const recommendations = generateRecommendations({
      totalSent,
      totalBounced: Math.max(0, totalBounced),
      totalOpened,
      totalClicked,
      totalSuppressed,
      bounceRate,
      openRate,
      clickRate,
      byBrand,
      byIsp,
      byNode,
    });

    const healthScore = calculateHealthScore({
      bounceRate,
      openRate,
      clickRate,
      suppressionRate,
      totalSent,
    });

    const existingReport = await db.select({ id: dailyReports.id })
      .from(dailyReports)
      .where(eq(dailyReports.reportDate, dayStart))
      .limit(1);

    if (existingReport.length > 0) {
      await db.delete(dailyReports).where(eq(dailyReports.id, existingReport[0].id));
    }

    await db.insert(dailyReports).values({
      reportDate: dayStart,
      totalSent,
      totalDelivered,
      totalBounced: Math.max(0, totalBounced),
      totalOpened,
      totalClicked,
      totalSuppressed,
      totalFailed,
      openRate: openRate.toFixed(2),
      clickRate: clickRate.toFixed(2),
      bounceRate: bounceRate.toFixed(2),
      suppressionRate: suppressionRate.toFixed(2),
      byBrand: JSON.stringify(byBrand),
      byIsp: JSON.stringify(byIsp),
      byNode: JSON.stringify(byNode),
      recommendations,
      healthScore,
    });

    console.log(`[DailyReport] Report generated: ${totalSent} sent, ${totalOpened} opened (${openRate.toFixed(1)}%), ${totalClicked} clicked, health score: ${healthScore}/100`);
  } catch (err) {
    console.error(`[DailyReport] Failed to generate report:`, err instanceof Error ? err.message : String(err));
  }
}

export function scheduleDailyReports(): void {
  const now = new Date();
  const nextMidnight = new Date(now);
  nextMidnight.setUTCHours(0, 0, 0, 0);
  nextMidnight.setUTCDate(nextMidnight.getUTCDate() + 1);
  const msUntilMidnight = nextMidnight.getTime() - now.getTime();

  console.log(`[DailyReport] Scheduled: next report in ${Math.round(msUntilMidnight / 60000)} minutes (midnight UTC)`);

  setTimeout(() => {
    generateDailyReport().catch(err =>
      console.error("[DailyReport] Scheduled report failed:", err instanceof Error ? err.message : String(err))
    );
    setInterval(() => {
      generateDailyReport().catch(err =>
        console.error("[DailyReport] Daily interval report failed:", err instanceof Error ? err.message : String(err))
      );
    }, 24 * 60 * 60 * 1000);
  }, msUntilMidnight);

  setTimeout(async () => {
    try {
      const yesterday = new Date();
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      yesterday.setUTCHours(0, 0, 0, 0);
      
      const existing = await db.select({ id: dailyReports.id })
        .from(dailyReports)
        .where(eq(dailyReports.reportDate, yesterday))
        .limit(1);
      
      if (existing.length === 0) {
        console.log("[DailyReport] No report for yesterday — generating now...");
        await generateDailyReport(yesterday);
      }
    } catch (err) {
      console.error("[DailyReport] Startup check failed:", err instanceof Error ? err.message : String(err));
    }
  }, 10000);
}
