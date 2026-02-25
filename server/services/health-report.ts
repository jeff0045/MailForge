import { dmarcReportsService } from "./dmarc-reports";
import { storage } from "../storage";
import { getProvider } from "../providers";
import type { Node, SendingDomain } from "@shared/schema";

interface HealthReportData {
  date: string;
  passRate: number;
  totalMessages: number;
  spfPassRate: number;
  dkimPassRate: number;
  topFailingSources: { ip: string; count: number; threatLevel: string }[];
  topSendingIps: { ip: string; count: number; status: string }[];
  ispBreakdown: { orgName: string; total: number; passed: number; passRate: number }[];
  policyStatus: { current: string; recommendation: string; readyForUpgrade: boolean };
  volumeTrend: { date: string; messages: number; passRate: number }[];
}

export class HealthReportService {
  async generateReport(domain?: string): Promise<HealthReportData> {
    const summary = await dmarcReportsService.getSummary(domain);
    const reports = await storage.getDmarcReports(domain);

    const ispBreakdown = reports.reduce((acc: Map<string, { total: number; passed: number }>, r) => {
      const org = r.orgName || "Unknown";
      const existing = acc.get(org) || { total: 0, passed: 0 };
      existing.total += r.totalMessages || 0;
      existing.passed += r.passedMessages || 0;
      acc.set(org, existing);
      return acc;
    }, new Map());

    const ispStats = Array.from(ispBreakdown.entries())
      .map(([orgName, data]) => ({
        orgName,
        total: data.total,
        passed: data.passed,
        passRate: data.total > 0 ? (data.passed / data.total) * 100 : 100,
      }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);

    const spfTotal = summary.authBreakdown.spfOnly.passed + summary.authBreakdown.spfOnly.failed;
    const dkimTotal = summary.authBreakdown.dkimOnly.passed + summary.authBreakdown.dkimOnly.failed;

    return {
      date: new Date().toISOString().split("T")[0],
      passRate: summary.alignmentRate,
      totalMessages: summary.totalMessages,
      spfPassRate: spfTotal > 0 ? (summary.authBreakdown.spfOnly.passed / spfTotal) * 100 : 100,
      dkimPassRate: dkimTotal > 0 ? (summary.authBreakdown.dkimOnly.passed / dkimTotal) * 100 : 100,
      topFailingSources: summary.failingSources.slice(0, 5),
      topSendingIps: summary.topSendingIps.slice(0, 5),
      ispBreakdown: ispStats,
      policyStatus: summary.policyProgression,
      volumeTrend: summary.volumeTrend.slice(-7),
    };
  }

  generateHtmlReport(data: HealthReportData): string {
    const getStatusColor = (rate: number) => rate >= 95 ? "#22c55e" : rate >= 80 ? "#f59e0b" : "#ef4444";
    const getThreatColor = (level: string) => level === "high" ? "#ef4444" : level === "medium" ? "#f59e0b" : "#6b7280";

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Daily Email Health Report - ${data.date}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f9fafb;">
  <div style="background: linear-gradient(135deg, #1e293b 0%, #334155 100%); color: white; padding: 24px; border-radius: 12px 12px 0 0;">
    <h1 style="margin: 0; font-size: 24px;">Email Health Report</h1>
    <p style="margin: 8px 0 0; opacity: 0.8;">${data.date}</p>
  </div>
  
  <div style="background: white; padding: 24px; border-radius: 0 0 12px 12px; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
    <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 18px;">Overall Performance</h2>
    
    <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 24px;">
      <div style="text-align: center; padding: 16px; background: #f8fafc; border-radius: 8px;">
        <div style="font-size: 28px; font-weight: bold; color: ${getStatusColor(data.passRate)};">${data.passRate.toFixed(1)}%</div>
        <div style="font-size: 12px; color: #64748b;">DMARC Pass</div>
      </div>
      <div style="text-align: center; padding: 16px; background: #f8fafc; border-radius: 8px;">
        <div style="font-size: 28px; font-weight: bold; color: ${getStatusColor(data.spfPassRate)};">${data.spfPassRate.toFixed(1)}%</div>
        <div style="font-size: 12px; color: #64748b;">SPF Pass</div>
      </div>
      <div style="text-align: center; padding: 16px; background: #f8fafc; border-radius: 8px;">
        <div style="font-size: 28px; font-weight: bold; color: ${getStatusColor(data.dkimPassRate)};">${data.dkimPassRate.toFixed(1)}%</div>
        <div style="font-size: 12px; color: #64748b;">DKIM Pass</div>
      </div>
    </div>

    <div style="padding: 16px; background: #f0fdf4; border-left: 4px solid #22c55e; border-radius: 4px; margin-bottom: 24px;">
      <strong>Total Messages:</strong> ${data.totalMessages.toLocaleString()}<br>
      <strong>Policy:</strong> p=${data.policyStatus.current}<br>
      <strong>Recommendation:</strong> ${data.policyStatus.recommendation}
    </div>

    ${data.topFailingSources.length > 0 ? `
    <h3 style="color: #dc2626; margin: 24px 0 12px;">Security Alerts: Unauthorized Sources</h3>
    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
      <tr style="background: #fef2f2;">
        <th style="padding: 8px; text-align: left; border-bottom: 1px solid #fecaca;">IP Address</th>
        <th style="padding: 8px; text-align: right; border-bottom: 1px solid #fecaca;">Failed Messages</th>
        <th style="padding: 8px; text-align: center; border-bottom: 1px solid #fecaca;">Threat Level</th>
      </tr>
      ${data.topFailingSources.map(s => `
      <tr>
        <td style="padding: 8px; border-bottom: 1px solid #f3f4f6;">${s.ip}</td>
        <td style="padding: 8px; text-align: right; border-bottom: 1px solid #f3f4f6;">${s.count}</td>
        <td style="padding: 8px; text-align: center; border-bottom: 1px solid #f3f4f6;">
          <span style="background: ${getThreatColor(s.threatLevel)}; color: white; padding: 2px 8px; border-radius: 4px; font-size: 12px;">${s.threatLevel.toUpperCase()}</span>
        </td>
      </tr>`).join("")}
    </table>
    ` : `<p style="color: #22c55e;">No unauthorized sending sources detected.</p>`}

    ${data.ispBreakdown.length > 0 ? `
    <h3 style="color: #1e293b; margin: 24px 0 12px;">ISP Performance Breakdown</h3>
    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
      <tr style="background: #f8fafc;">
        <th style="padding: 8px; text-align: left; border-bottom: 1px solid #e2e8f0;">Provider</th>
        <th style="padding: 8px; text-align: right; border-bottom: 1px solid #e2e8f0;">Messages</th>
        <th style="padding: 8px; text-align: right; border-bottom: 1px solid #e2e8f0;">Pass Rate</th>
      </tr>
      ${data.ispBreakdown.map(isp => `
      <tr>
        <td style="padding: 8px; border-bottom: 1px solid #f3f4f6;">${isp.orgName}</td>
        <td style="padding: 8px; text-align: right; border-bottom: 1px solid #f3f4f6;">${isp.total.toLocaleString()}</td>
        <td style="padding: 8px; text-align: right; border-bottom: 1px solid #f3f4f6; color: ${getStatusColor(isp.passRate)};">${isp.passRate.toFixed(1)}%</td>
      </tr>`).join("")}
    </table>
    ` : ""}

    <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b;">
      <p>This report was automatically generated by MailForge at ${new Date().toISOString()}</p>
      <p>Review your DMARC reports regularly to maintain deliverability and protect your domain from spoofing.</p>
    </div>
  </div>
</body>
</html>`;
  }

  async sendReport(node: Node, domain: SendingDomain, recipientEmail: string, reportDomain?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const reportData = await this.generateReport(reportDomain);
      const html = this.generateHtmlReport(reportData);

      const provider = getProvider(node);
      if (!provider) {
        return { success: false, error: `Unknown provider type: ${node.type}` };
      }

      const result = await provider.send({
        to: recipientEmail,
        from: `reports@${domain.domain}`,
        fromName: "MailForge Health Reports",
        subject: `Daily Email Health Report - ${reportData.date}`,
        html,
        text: `DMARC Pass Rate: ${reportData.passRate.toFixed(1)}%\nTotal Messages: ${reportData.totalMessages}\nPolicy: p=${reportData.policyStatus.current}\n\nView the full HTML report for detailed metrics.`,
        headers: {},
      }, { node, domain });

      if (result.success) {
        console.log(`[HealthReport] Sent daily report to ${recipientEmail}`);
      }

      return { success: result.success, error: result.error };
    } catch (error) {
      console.error("[HealthReport] Failed to send report:", error);
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }
}

export const healthReportService = new HealthReportService();
