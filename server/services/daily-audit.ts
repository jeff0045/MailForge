import { storage } from "../storage";
import { UniversalInjectionEngine } from "./localization";
import { alertSystem } from "./alert-system";
import type { Brand, Template } from "@shared/schema";

export interface AuditCheckResult {
  name: string;
  status: "pass" | "fail" | "warning";
  message: string;
  details?: string;
  duration?: number;
}

export interface DailyAuditReport {
  timestamp: string;
  overallStatus: "healthy" | "warning" | "critical";
  checks: AuditCheckResult[];
  summary: {
    total: number;
    passed: number;
    warnings: number;
    failed: number;
  };
  brandStats: {
    total: number;
    assetsOnline: number;
    assetsOffline: string[];
  };
  languageStats: {
    total: number;
    valid: number;
    invalid: string[];
  };
  unsubscribeStats: {
    last24Hours: number;
    byBrand: { brandName: string; count: number }[];
  };
  renderTest?: {
    success: boolean;
    brand: string;
    language: string;
    rawTagsFound: string[];
    imageVerified: boolean;
    ctaVerified: boolean;
  };
}

export class DailyAuditService {
  private async checkEngineIntegrity(): Promise<AuditCheckResult> {
    const start = Date.now();
    try {
      const engine = new UniversalInjectionEngine();
      engine.setAppDomain("test.mailforge.io");
      engine.setContact({
        id: 1,
        email: "test@example.com",
        firstName: "Test",
        lastName: "User",
        language: "en",
      });
      
      return {
        name: "Engine Integrity",
        status: "pass",
        message: "UniversalInjectionEngine loaded successfully",
        duration: Date.now() - start,
      };
    } catch (error) {
      return {
        name: "Engine Integrity",
        status: "fail",
        message: "Failed to initialize UniversalInjectionEngine",
        details: error instanceof Error ? error.message : String(error),
        duration: Date.now() - start,
      };
    }
  }

  private async checkBrandAssets(): Promise<{
    result: AuditCheckResult;
    stats: { total: number; assetsOnline: number; assetsOffline: string[] };
  }> {
    const start = Date.now();
    const brands = await storage.getBrands();
    const offlineAssets: string[] = [];
    let checkedCount = 0;

    for (const brand of brands) {
      const urls: { name: string; url: string | null }[] = [
        { name: `${brand.name} logo`, url: brand.logoUrl },
        { name: `${brand.name} hero`, url: brand.heroImageUrl },
        { name: `${brand.name} footer`, url: brand.footerLogoUrl },
      ];

      for (const { name, url } of urls) {
        if (url && url.startsWith("http")) {
          try {
            const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
            if (!response.ok) {
              offlineAssets.push(`${name}: ${response.status}`);
            }
            checkedCount++;
          } catch (error) {
            offlineAssets.push(`${name}: timeout/unreachable`);
            checkedCount++;
          }
        }
      }
    }

    const allOnline = offlineAssets.length === 0;
    return {
      result: {
        name: "Brand Assets",
        status: allOnline ? "pass" : offlineAssets.length > 2 ? "fail" : "warning",
        message: allOnline
          ? `All ${brands.length} brands have accessible assets`
          : `${offlineAssets.length} asset(s) offline or unreachable`,
        details: offlineAssets.length > 0 ? offlineAssets.join("; ") : undefined,
        duration: Date.now() - start,
      },
      stats: {
        total: brands.length,
        assetsOnline: checkedCount - offlineAssets.length,
        assetsOffline: offlineAssets,
      },
    };
  }

  private async checkRenderingLogic(testBrand?: Brand, testLanguage = "pt_BR"): Promise<{
    result: AuditCheckResult;
    renderTest: DailyAuditReport["renderTest"];
  }> {
    const start = Date.now();
    const brands = await storage.getBrands();
    const brand = testBrand || brands[0];
    
    if (!brand) {
      return {
        result: {
          name: "Rendering Test",
          status: "warning",
          message: "No brands available for render test",
          duration: Date.now() - start,
        },
        renderTest: undefined,
      };
    }

    const templates = await storage.getTemplates();
    const template = templates.find((t) => t.brandId === brand.id) || templates[0];

    try {
      const engine = new UniversalInjectionEngine();
      engine.setAppDomain("test.mailforge.io");
      engine.setContact({
        id: 1,
        email: "test@example.com",
        firstName: "Test",
        lastName: "User",
        language: testLanguage,
        brandId: brand.id,
      });

      engine.setBrand({
        name: brand.name,
        logoUrl: brand.logoUrl || undefined,
        primaryColor: brand.primaryColor || undefined,
        secondaryColor: brand.secondaryColor || undefined,
        ctaColor: brand.ctaColor || undefined,
        websiteUrl: brand.websiteUrl || undefined,
        footerLogoUrl: brand.footerLogoUrl || undefined,
        heroImageUrl: brand.heroImageUrl || undefined,
      });

      if (brand.translations) {
        try {
          const translations = typeof brand.translations === "string"
            ? JSON.parse(brand.translations)
            : brand.translations;
          engine.setTranslations(translations);
        } catch (e) { console.warn(`[daily-audit] translations_parse_failed brand=${brand.id}: ${e instanceof Error ? e.message : e}`); }
      }

      const testHtml = template?.html || `
        <html>
          <body>
            <p>Hello {{ first_name }}!</p>
            <p>Welcome to {{ brand_name }}</p>
            <p>{{ t.cta_play_now }}</p>
            <img src="{{ brand.logo_url }}" />
            <a href="{{ brand.cta_url }}">Click Here</a>
          </body>
        </html>
      `;

      const rendered = engine.render(testHtml);
      
      const rawTagPatterns = [
        /\{\{\s*[^}]+\s*\}\}/g,
        /\{\{\s*t\.[^}]+\s*\}\}/g,
        /\{\{\s*brand\.[^}]+\s*\}\}/g,
      ];
      
      const rawTagsFound: string[] = [];
      for (const pattern of rawTagPatterns) {
        const matches = rendered.match(pattern);
        if (matches) {
          rawTagsFound.push(...matches);
        }
      }

      const hasRawTags = rawTagsFound.length > 0;
      const imageVerified = !rendered.includes("{{ brand.logo_url }}") && 
                           !rendered.includes("{{brand.logo_url}}");
      const ctaVerified = !rendered.includes("{{ brand.cta_url }}") && 
                         !rendered.includes("{{brand.cta_url}}");

      return {
        result: {
          name: "Rendering Test",
          status: hasRawTags ? "fail" : "pass",
          message: hasRawTags
            ? `CRITICAL: ${rawTagsFound.length} raw tag(s) found in rendered output`
            : `Rendering successful for ${brand.name} (${testLanguage})`,
          details: hasRawTags ? `Raw tags: ${rawTagsFound.slice(0, 5).join(", ")}` : undefined,
          duration: Date.now() - start,
        },
        renderTest: {
          success: !hasRawTags,
          brand: brand.name,
          language: testLanguage,
          rawTagsFound: rawTagsFound.slice(0, 10),
          imageVerified,
          ctaVerified,
        },
      };
    } catch (error) {
      return {
        result: {
          name: "Rendering Test",
          status: "fail",
          message: "Rendering engine threw an exception",
          details: error instanceof Error ? error.message : String(error),
          duration: Date.now() - start,
        },
        renderTest: {
          success: false,
          brand: brand.name,
          language: testLanguage,
          rawTagsFound: [],
          imageVerified: false,
          ctaVerified: false,
        },
      };
    }
  }

  private async checkDatabaseConnectivity(): Promise<AuditCheckResult> {
    const start = Date.now();
    try {
      const contacts = await storage.getAllContacts();
      const brands = await storage.getBrands();
      const campaigns = await storage.getCampaigns();
      
      return {
        name: "Database Connectivity",
        status: "pass",
        message: `Database accessible (${contacts.length} contacts, ${brands.length} brands, ${campaigns.length} campaigns)`,
        duration: Date.now() - start,
      };
    } catch (error) {
      return {
        name: "Database Connectivity",
        status: "fail",
        message: "Database connection failed",
        details: error instanceof Error ? error.message : String(error),
        duration: Date.now() - start,
      };
    }
  }

  private async checkUnsubscribeSystem(): Promise<{
    result: AuditCheckResult;
    stats: DailyAuditReport["unsubscribeStats"];
  }> {
    const start = Date.now();
    try {
      const subscriptions: { status: string; brandId: number; unsubscribedAt: Date | null }[] = [];
      const brands = await storage.getBrands();
      const contacts = await storage.getAllContacts();
      
      for (const contact of contacts.slice(0, 100)) {
        const subs = await storage.getContactBrandSubscriptions(contact.id);
        subscriptions.push(...subs.map(s => ({ 
          status: s.status, 
          brandId: s.brandId, 
          unsubscribedAt: s.unsubscribedAt 
        })));
      }
      
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      
      const recentUnsubscribes = subscriptions.filter(
        (s) => s.status === "unsubscribed" && s.unsubscribedAt && new Date(s.unsubscribedAt) > yesterday
      );

      const byBrand: { brandName: string; count: number }[] = [];
      const brandCounts = new Map<number, number>();
      
      for (const sub of recentUnsubscribes) {
        brandCounts.set(sub.brandId, (brandCounts.get(sub.brandId) || 0) + 1);
      }
      
      brandCounts.forEach((count, brandId) => {
        const brand = brands.find((b) => b.id === brandId);
        byBrand.push({ brandName: brand?.name || `Brand ${brandId}`, count });
      });

      return {
        result: {
          name: "Unsubscribe System",
          status: "pass",
          message: `Per-brand unsubscribe system operational (${recentUnsubscribes.length} opt-outs in last 24h)`,
          duration: Date.now() - start,
        },
        stats: {
          last24Hours: recentUnsubscribes.length,
          byBrand,
        },
      };
    } catch (error) {
      return {
        result: {
          name: "Unsubscribe System",
          status: "fail",
          message: "Failed to check unsubscribe system",
          details: error instanceof Error ? error.message : String(error),
          duration: Date.now() - start,
        },
        stats: { last24Hours: 0, byBrand: [] },
      };
    }
  }

  private async checkTranslations(): Promise<{
    result: AuditCheckResult;
    stats: { total: number; valid: number; invalid: string[] };
  }> {
    const start = Date.now();
    const brands = await storage.getBrands();
    const supportedLanguages = ["en", "pt_BR", "es", "de", "fr", "uk", "it", "pl", "ru", "ja", "ko", "zh"];
    const invalidTranslations: string[] = [];
    let validCount = 0;

    for (const brand of brands) {
      if (brand.translations) {
        try {
          const translations = typeof brand.translations === "string"
            ? JSON.parse(brand.translations)
            : brand.translations;
          
          for (const lang of Object.keys(translations)) {
            if (typeof translations[lang] === "object" && translations[lang] !== null) {
              validCount++;
            } else {
              invalidTranslations.push(`${brand.name}:${lang}`);
            }
          }
        } catch {
          invalidTranslations.push(`${brand.name}: invalid JSON`);
        }
      }
    }

    return {
      result: {
        name: "Translation Validation",
        status: invalidTranslations.length === 0 ? "pass" : "warning",
        message: invalidTranslations.length === 0
          ? `${validCount} translation sets validated`
          : `${invalidTranslations.length} translation issue(s) found`,
        details: invalidTranslations.length > 0 ? invalidTranslations.join("; ") : undefined,
        duration: Date.now() - start,
      },
      stats: {
        total: supportedLanguages.length,
        valid: validCount,
        invalid: invalidTranslations,
      },
    };
  }

  private async checkNodeHealth(): Promise<AuditCheckResult> {
    const start = Date.now();
    try {
      const nodes = await storage.getNodes();
      const activeNodes = nodes.filter((n) => n.status === "active");
      const drainingNodes = nodes.filter((n) => n.status === "draining");
      const disabledNodes = nodes.filter((n) => n.status === "disabled");

      if (activeNodes.length === 0) {
        return {
          name: "Sending Nodes",
          status: "fail",
          message: "CRITICAL: No active sending nodes available",
          details: `${nodes.length} total nodes, all inactive`,
          duration: Date.now() - start,
        };
      }

      return {
        name: "Sending Nodes",
        status: drainingNodes.length > 0 ? "warning" : "pass",
        message: `${activeNodes.length} active, ${drainingNodes.length} draining, ${disabledNodes.length} disabled`,
        duration: Date.now() - start,
      };
    } catch (error) {
      return {
        name: "Sending Nodes",
        status: "fail",
        message: "Failed to check node status",
        details: error instanceof Error ? error.message : String(error),
        duration: Date.now() - start,
      };
    }
  }

  private async checkDomainHealth(): Promise<AuditCheckResult> {
    const start = Date.now();
    try {
      const domains = await storage.getDomains();
      const verifiedDomains = domains.filter((d) => 
        d.dkimStatus === "verified" && d.spfStatus === "verified"
      );
      const pendingDomains = domains.filter((d) => 
        d.dkimStatus !== "verified" || d.spfStatus !== "verified"
      );

      if (verifiedDomains.length === 0 && domains.length > 0) {
        return {
          name: "Sending Domains",
          status: "warning",
          message: `${domains.length} domain(s) configured, ${pendingDomains.length} pending DNS verification`,
          details: "Complete DKIM/SPF setup to verify domains",
          duration: Date.now() - start,
        };
      }

      return {
        name: "Sending Domains",
        status: domains.length > 0 ? "pass" : "warning",
        message: `${domains.length} domain(s) configured, ${verifiedDomains.length} fully verified`,
        duration: Date.now() - start,
      };
    } catch (error) {
      return {
        name: "Sending Domains",
        status: "fail",
        message: "Failed to check domain status",
        details: error instanceof Error ? error.message : String(error),
        duration: Date.now() - start,
      };
    }
  }

  async runFullAudit(options?: {
    testBrandId?: number;
    testLanguage?: string;
  }): Promise<DailyAuditReport> {
    console.log("[DailyAudit] Starting full system audit...");
    const timestamp = new Date().toISOString();

    let testBrand: Brand | undefined;
    if (options?.testBrandId) {
      testBrand = await storage.getBrand(options.testBrandId);
    }

    const [
      engineCheck,
      brandAssetsResult,
      renderResult,
      dbCheck,
      unsubscribeResult,
      translationResult,
      nodeCheck,
      domainCheck,
    ] = await Promise.all([
      this.checkEngineIntegrity(),
      this.checkBrandAssets(),
      this.checkRenderingLogic(testBrand, options?.testLanguage || "pt_BR"),
      this.checkDatabaseConnectivity(),
      this.checkUnsubscribeSystem(),
      this.checkTranslations(),
      this.checkNodeHealth(),
      this.checkDomainHealth(),
    ]);

    const checks = [
      engineCheck,
      brandAssetsResult.result,
      renderResult.result,
      dbCheck,
      unsubscribeResult.result,
      translationResult.result,
      nodeCheck,
      domainCheck,
    ];

    const passed = checks.filter((c) => c.status === "pass").length;
    const warnings = checks.filter((c) => c.status === "warning").length;
    const failed = checks.filter((c) => c.status === "fail").length;

    let overallStatus: DailyAuditReport["overallStatus"] = "healthy";
    if (failed > 0) {
      overallStatus = "critical";
    } else if (warnings > 0) {
      overallStatus = "warning";
    }

    const report: DailyAuditReport = {
      timestamp,
      overallStatus,
      checks,
      summary: {
        total: checks.length,
        passed,
        warnings,
        failed,
      },
      brandStats: brandAssetsResult.stats,
      languageStats: translationResult.stats,
      unsubscribeStats: unsubscribeResult.stats,
      renderTest: renderResult.renderTest,
    };

    console.log(`[DailyAudit] Audit complete: ${overallStatus.toUpperCase()} (${passed}/${checks.length} passed)`);
    
    return report;
  }

  async runAuditWithAlerts(options?: {
    testBrandId?: number;
    testLanguage?: string;
  }): Promise<DailyAuditReport> {
    const report = await this.runFullAudit(options);

    if (report.overallStatus === "critical") {
      const failedChecks = report.checks.filter((c) => c.status === "fail");
      const failedNames = failedChecks.map((c) => c.name).join(", ");
      
      await alertSystem.sendAlert({
        type: "daily_audit_critical",
        severity: "critical",
        title: "Daily Audit CRITICAL: System Not Ready",
        message: `${report.summary.failed} critical check(s) failed: ${failedNames}. Do NOT send 100k emails until resolved.`,
        resourceType: "system",
        metadata: {
          summary: report.summary,
          failedChecks: failedChecks.map((c) => ({ name: c.name, message: c.message, details: c.details })),
          renderTest: report.renderTest,
        },
        timestamp: new Date(),
      });

      console.log(`[DailyAudit] ALERT SENT: Critical issues detected - ${failedNames}`);
    } else if (report.overallStatus === "warning") {
      const warningChecks = report.checks.filter((c) => c.status === "warning");
      console.log(`[DailyAudit] Warnings detected (no alert): ${warningChecks.map((c) => c.name).join(", ")}`);
    }

    return report;
  }

  generateHtmlReport(report: DailyAuditReport): string {
    const statusColors = {
      healthy: "#22c55e",
      warning: "#f59e0b",
      critical: "#ef4444",
    };

    const checkStatusIcon = (status: string) => {
      switch (status) {
        case "pass": return "✅";
        case "warning": return "⚠️";
        case "fail": return "❌";
        default: return "❓";
      }
    };

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>MailForge Daily Audit Report</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 700px; margin: 0 auto; padding: 20px; background: #f9fafb;">
  <div style="background: linear-gradient(135deg, #1e293b 0%, #334155 100%); color: white; padding: 24px; border-radius: 12px 12px 0 0;">
    <h1 style="margin: 0; font-size: 24px;">Daily MailForge Status Report</h1>
    <p style="margin: 8px 0 0; opacity: 0.8;">${new Date(report.timestamp).toLocaleString()}</p>
  </div>

  <div style="background: white; padding: 24px; border-radius: 0 0 12px 12px; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
    <div style="text-align: center; padding: 20px; margin-bottom: 24px; background: ${statusColors[report.overallStatus]}20; border-radius: 8px; border: 2px solid ${statusColors[report.overallStatus]};">
      <div style="font-size: 48px; margin-bottom: 8px;">${report.overallStatus === "healthy" ? "🚀" : report.overallStatus === "warning" ? "⚠️" : "🚨"}</div>
      <div style="font-size: 24px; font-weight: bold; color: ${statusColors[report.overallStatus]};">${report.overallStatus.toUpperCase()}</div>
      <div style="color: #64748b; margin-top: 4px;">${report.summary.passed}/${report.summary.total} checks passed</div>
    </div>

    <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 18px;">System Checks</h2>
    <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
      ${report.checks.map(check => `
      <tr style="border-bottom: 1px solid #e2e8f0;">
        <td style="padding: 12px 8px; font-size: 20px; width: 30px;">${checkStatusIcon(check.status)}</td>
        <td style="padding: 12px 8px;">
          <div style="font-weight: 600; color: #1e293b;">${check.name}</div>
          <div style="font-size: 14px; color: #64748b;">${check.message}</div>
          ${check.details ? `<div style="font-size: 12px; color: #94a3b8; margin-top: 4px;">${check.details}</div>` : ""}
        </td>
        <td style="padding: 12px 8px; text-align: right; font-size: 12px; color: #94a3b8;">${check.duration ? `${check.duration}ms` : ""}</td>
      </tr>`).join("")}
    </table>

    ${report.renderTest ? `
    <h2 style="margin: 24px 0 16px; color: #1e293b; font-size: 18px;">Render Test Results</h2>
    <div style="background: #f8fafc; padding: 16px; border-radius: 8px; margin-bottom: 24px;">
      <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px;">
        <div><strong>Brand:</strong> ${report.renderTest.brand}</div>
        <div><strong>Language:</strong> ${report.renderTest.language}</div>
        <div>${report.renderTest.imageVerified ? "✅" : "❌"} Brand Images</div>
        <div>${report.renderTest.ctaVerified ? "✅" : "❌"} CTA Links</div>
      </div>
      ${report.renderTest.rawTagsFound.length > 0 ? `
      <div style="margin-top: 12px; padding: 12px; background: #fef2f2; border-radius: 4px; color: #dc2626;">
        <strong>Raw Tags Found:</strong><br/>
        <code style="font-size: 12px;">${report.renderTest.rawTagsFound.join(", ")}</code>
      </div>` : ""}
    </div>` : ""}

    ${report.unsubscribeStats.last24Hours > 0 ? `
    <div style="background: #fef9c3; padding: 16px; border-radius: 8px; margin-bottom: 24px; border-left: 4px solid #eab308;">
      <strong>⚠️ Unsubscribe Activity (Last 24h)</strong>
      <div style="margin-top: 8px;">${report.unsubscribeStats.last24Hours} user(s) unsubscribed</div>
      ${report.unsubscribeStats.byBrand.map(b => `<div style="font-size: 14px; color: #64748b;">• ${b.brandName}: ${b.count}</div>`).join("")}
    </div>` : ""}

    <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; margin-bottom: 24px;">
      <div style="background: #f0fdf4; padding: 16px; border-radius: 8px; text-align: center;">
        <div style="font-size: 28px; font-weight: bold; color: #22c55e;">${report.brandStats.total}</div>
        <div style="font-size: 12px; color: #64748b;">Brands Configured</div>
      </div>
      <div style="background: #f0f9ff; padding: 16px; border-radius: 8px; text-align: center;">
        <div style="font-size: 28px; font-weight: bold; color: #0ea5e9;">${report.languageStats.valid}</div>
        <div style="font-size: 12px; color: #64748b;">Translation Sets</div>
      </div>
    </div>

    <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b; text-align: center;">
      Generated by MailForge Daily Audit System<br/>
      ${report.overallStatus === "healthy" ? "ALL SYSTEMS GO: Ready for 100k+ daily send" : "Action required before sending"}
    </div>
  </div>
</body>
</html>`;
  }
}

export const dailyAuditService = new DailyAuditService();
