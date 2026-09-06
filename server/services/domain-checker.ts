import * as dns from "dns";
import { promisify } from "util";

const resolveTxt = promisify(dns.resolveTxt);
const resolveMx = promisify(dns.resolveMx);
const resolveNs = promisify(dns.resolveNs);
const resolve4 = promisify(dns.resolve4);

export type RiskLevel = "low" | "medium" | "high" | "critical";
export type CheckStatus = "pass" | "warning" | "fail" | "unknown";

interface BlacklistResult {
  name: string;
  listed: boolean;
  detail?: string;
}

interface DnsCheckResult {
  hasMx: boolean;
  hasSpf: boolean;
  hasDkim: boolean;
  hasDmarc: boolean;
  mxRecords: string[];
  spfRecord: string | null;
  dmarcPolicy: string | null;
  nameservers: string[];
}

interface DomainHistoryResult {
  isNewDomain: boolean;
  hasMailHistory: boolean;
  potentiallyBurned: boolean;
  indicators: string[];
}

interface ReadinessScore {
  overall: number;
  riskLevel: RiskLevel;
  recommendation: "safe_to_buy" | "proceed_with_caution" | "high_risk" | "do_not_buy";
  factors: { name: string; score: number; weight: number; status: CheckStatus }[];
}

export interface DomainCheckResult {
  domain: string;
  timestamp: Date;
  blacklistCheck: {
    status: CheckStatus;
    listedOn: BlacklistResult[];
    cleanOn: BlacklistResult[];
    totalChecked: number;
  };
  dnsCheck: {
    status: CheckStatus;
    records: DnsCheckResult;
    issues: string[];
  };
  historyCheck: {
    status: CheckStatus;
    result: DomainHistoryResult;
  };
  readiness: ReadinessScore;
  recommendations: string[];
}

// Domain blacklists (DNSBL format - domain is queried directly for DBL-style lists)
const DOMAIN_BLACKLISTS = [
  { name: "Spamhaus DBL", zone: "dbl.spamhaus.org", critical: true },
  { name: "SURBL Multi", zone: "multi.surbl.org", critical: true },
  { name: "URIBL Black", zone: "black.uribl.com", critical: false },
  { name: "Spamcop", zone: "bl.spamcop.net", critical: false },
  { name: "Barracuda", zone: "b.barracudacentral.org", critical: false },
];

// Suspicious TLD patterns
const SUSPICIOUS_TLDS = [".xyz", ".top", ".work", ".click", ".link", ".gq", ".ml", ".cf", ".tk", ".ga"];

// Spam-associated domain patterns
const SPAM_PATTERNS = [
  /\d{4,}/,
  /free|cheap|discount|offer|deal|win|prize|lottery/i,
  /pills?|pharma|meds?|rx/i,
  /casino|betting|poker|slots/i,
];

export class DomainCheckerService {
  private readonly DNS_TIMEOUT = 5000;

  /**
   * Run comprehensive domain check before purchase
   */
  async checkDomain(domain: string): Promise<DomainCheckResult> {
    const normalizedDomain = domain.toLowerCase().trim().replace(/^(https?:\/\/|www\.)/, "");
    
    const [blacklistCheck, dnsCheck, historyCheck] = await Promise.all([
      this.checkBlacklists(normalizedDomain),
      this.checkDnsRecords(normalizedDomain),
      this.checkDomainHistory(normalizedDomain),
    ]);

    const recommendations: string[] = [];
    const readiness = this.calculateReadinessScore(blacklistCheck, dnsCheck, historyCheck, normalizedDomain, recommendations);

    return {
      domain: normalizedDomain,
      timestamp: new Date(),
      blacklistCheck,
      dnsCheck,
      historyCheck,
      readiness,
      recommendations,
    };
  }

  /**
   * Check domain against DNSBL blacklists with timeout
   */
  private async checkBlacklists(domain: string): Promise<DomainCheckResult["blacklistCheck"]> {
    const results = await Promise.all(
      DOMAIN_BLACKLISTS.map(bl => this.queryDnsbl(domain, bl.zone, bl.name, bl.critical))
    );

    const listedOn = results.filter(r => r.listed);
    const cleanOn = results.filter(r => !r.listed);

    let status: CheckStatus = "pass";
    if (listedOn.length > 0) {
      const hasCritical = listedOn.some(b => 
        b.name.includes("Spamhaus") || b.name.includes("SURBL")
      );
      status = hasCritical ? "fail" : "warning";
    }

    return {
      status,
      listedOn,
      cleanOn,
      totalChecked: results.length,
    };
  }

  /**
   * Query a single DNSBL with timeout
   */
  private async queryDnsbl(domain: string, zone: string, name: string, critical: boolean): Promise<BlacklistResult> {
    const lookupDomain = `${domain}.${zone}`;
    
    try {
      const result = await Promise.race([
        resolve4(lookupDomain),
        new Promise<null>((_, reject) => 
          setTimeout(() => reject(new Error("timeout")), this.DNS_TIMEOUT)
        ),
      ]);
      
      if (result) {
        return { 
          name, 
          listed: true, 
          detail: `Listed in ${name}${critical ? " (critical)" : ""}` 
        };
      }
      return { name, listed: false };
    } catch (error) {
      // NXDOMAIN or timeout means not listed (or check failed)
      return { name, listed: false };
    }
  }

  /**
   * Check existing DNS records
   */
  private async checkDnsRecords(domain: string): Promise<DomainCheckResult["dnsCheck"]> {
    const records: DnsCheckResult = {
      hasMx: false,
      hasSpf: false,
      hasDkim: false,
      hasDmarc: false,
      mxRecords: [],
      spfRecord: null,
      dmarcPolicy: null,
      nameservers: [],
    };
    const issues: string[] = [];

    // Check MX records
    try {
      const mxRecords = await this.dnsWithTimeout(resolveMx(domain));
      if (mxRecords && mxRecords.length > 0) {
        records.hasMx = true;
        records.mxRecords = mxRecords.map(r => r.exchange);
      }
    } catch { /* No MX records */ }

    // Check SPF record
    try {
      const txtRecords = await this.dnsWithTimeout(resolveTxt(domain));
      if (txtRecords) {
        const spfRecord = txtRecords.flat().find(r => r.startsWith("v=spf1"));
        if (spfRecord) {
          records.hasSpf = true;
          records.spfRecord = spfRecord;
          
          if (spfRecord.includes("+all")) {
            issues.push("SPF record allows any sender (+all) - indicates spam domain");
          }
        }
      }
    } catch { /* No TXT records */ }

    // Check DMARC
    try {
      const dmarcRecords = await this.dnsWithTimeout(resolveTxt(`_dmarc.${domain}`));
      if (dmarcRecords) {
        const dmarcRecord = dmarcRecords.flat().find(r => r.startsWith("v=DMARC1"));
        if (dmarcRecord) {
          records.hasDmarc = true;
          const policyMatch = dmarcRecord.match(/p=(\w+)/);
          records.dmarcPolicy = policyMatch ? policyMatch[1] : null;
        }
      }
    } catch { /* No DMARC */ }

    // Check DKIM (expanded selector list)
    const selectors = ["default", "google", "mail", "selector1", "selector2", "k1", "s1", "s2", "mandrill", "zendesk"];
    for (const selector of selectors) {
      try {
        await this.dnsWithTimeout(resolveTxt(`${selector}._domainkey.${domain}`));
        records.hasDkim = true;
        break;
      } catch { /* Continue */ }
    }

    // Check nameservers
    try {
      const ns = await this.dnsWithTimeout(resolveNs(domain));
      if (ns) records.nameservers = ns;
    } catch {
      issues.push("Could not resolve nameservers - domain may not be registered");
    }

    // Determine status
    let status: CheckStatus = "pass";
    if (issues.some(i => i.includes("+all"))) {
      status = "fail";
    } else if (issues.length > 0) {
      status = "warning";
    }

    return { status, records, issues };
  }

  /**
   * DNS query with timeout
   */
  private async dnsWithTimeout<T>(promise: Promise<T>): Promise<T | null> {
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => 
          setTimeout(() => resolve(null), this.DNS_TIMEOUT)
        ),
      ]);
    } catch {
      return null;
    }
  }

  /**
   * Check domain history for spam indicators
   */
  private async checkDomainHistory(domain: string): Promise<DomainCheckResult["historyCheck"]> {
    const indicators: string[] = [];
    let potentiallyBurned = false;

    const hasMailHistory = await this.hasMailInfrastructure(domain);
    
    // Check TLD
    const tld = "." + domain.split(".").pop()?.toLowerCase();
    if (SUSPICIOUS_TLDS.includes(tld)) {
      indicators.push(`TLD ${tld} has higher spam association`);
    }

    // Check domain name patterns
    for (const pattern of SPAM_PATTERNS) {
      if (pattern.test(domain)) {
        indicators.push("Domain name contains spam-associated keywords");
        potentiallyBurned = true;
        break;
      }
    }

    // If existing mail infra + spam indicators = likely burned
    if (hasMailHistory && indicators.length > 0) {
      potentiallyBurned = true;
      indicators.push("Existing mail infrastructure with concerning signals");
    }

    const status: CheckStatus = potentiallyBurned ? "fail" : 
                                 indicators.length > 0 ? "warning" : "pass";

    return {
      status,
      result: {
        isNewDomain: !hasMailHistory,
        hasMailHistory,
        potentiallyBurned,
        indicators,
      },
    };
  }

  private async hasMailInfrastructure(domain: string): Promise<boolean> {
    try {
      const mxRecords = await this.dnsWithTimeout(resolveMx(domain));
      return mxRecords !== null && mxRecords.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Calculate readiness score with clamped values
   */
  private calculateReadinessScore(
    blacklistCheck: DomainCheckResult["blacklistCheck"],
    dnsCheck: DomainCheckResult["dnsCheck"],
    historyCheck: DomainCheckResult["historyCheck"],
    domain: string,
    recommendations: string[]
  ): ReadinessScore {
    const factors: ReadinessScore["factors"] = [];

    // Blacklist score (weight: 40%)
    let blacklistScore = 100;
    if (blacklistCheck.listedOn.length > 0) {
      const hasCritical = blacklistCheck.listedOn.some(b => 
        b.name.includes("Spamhaus") || b.name.includes("SURBL")
      );
      blacklistScore = hasCritical ? 0 : 40;
      recommendations.push(`Listed on ${blacklistCheck.listedOn.length} blacklist(s) - request delisting before use`);
    }
    factors.push({
      name: "Blacklist Status",
      score: Math.max(0, Math.min(100, blacklistScore)),
      weight: 40,
      status: blacklistCheck.status,
    });

    // DNS cleanliness score (weight: 25%)
    let dnsScore = 100;
    if (dnsCheck.records.hasSpf && dnsCheck.records.spfRecord?.includes("+all")) {
      dnsScore = 0;
      recommendations.push("Remove permissive SPF record (+all) before using");
    } else if (dnsCheck.issues.length > 0) {
      dnsScore = Math.max(0, 100 - (dnsCheck.issues.length * 15));
    }
    // Clean slate (no existing records) is good
    if (!dnsCheck.records.hasMx && !dnsCheck.records.hasSpf && !dnsCheck.records.hasDmarc) {
      recommendations.push("Clean DNS slate - ready for fresh configuration");
    }
    factors.push({
      name: "DNS Configuration",
      score: Math.max(0, Math.min(100, dnsScore)),
      weight: 25,
      status: dnsCheck.status,
    });

    // History score (weight: 25%)
    let historyScore = 100;
    if (historyCheck.result.potentiallyBurned) {
      historyScore = 10;
      recommendations.push("Domain shows spam indicators - consider alternative");
    } else if (historyCheck.result.indicators.length > 0) {
      historyScore = 65;
      recommendations.push("Minor risk indicators - use extended warmup");
    }
    factors.push({
      name: "Domain History",
      score: Math.max(0, Math.min(100, historyScore)),
      weight: 25,
      status: historyCheck.status,
    });

    // TLD reputation score (weight: 10%)
    const tld = "." + domain.split(".").pop()?.toLowerCase();
    const tldScore = SUSPICIOUS_TLDS.includes(tld) ? 50 : 100;
    factors.push({
      name: "TLD Reputation",
      score: tldScore,
      weight: 10,
      status: tldScore === 100 ? "pass" : "warning",
    });
    if (tldScore < 100) {
      recommendations.push(`TLD ${tld} has spam association - consider .com/.net/.org`);
    }

    // Calculate weighted average (clamped 0-100)
    const overall = Math.round(Math.max(0, Math.min(100,
      factors.reduce((sum, f) => sum + (f.score * f.weight), 0) / 100
    )));

    // Determine risk level
    let riskLevel: RiskLevel;
    let recommendation: ReadinessScore["recommendation"];

    if (overall >= 85) {
      riskLevel = "low";
      recommendation = "safe_to_buy";
      recommendations.push("Domain appears clean - safe to purchase");
    } else if (overall >= 60) {
      riskLevel = "medium";
      recommendation = "proceed_with_caution";
      recommendations.push("Some concerns - purchase with caution");
    } else if (overall >= 30) {
      riskLevel = "high";
      recommendation = "high_risk";
      recommendations.push("Significant risks - not recommended");
    } else {
      riskLevel = "critical";
      recommendation = "do_not_buy";
      recommendations.push("Critical issues - do not purchase");
    }

    return { overall, riskLevel, recommendation, factors };
  }
}

export const domainCheckerService = new DomainCheckerService();
