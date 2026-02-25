import * as dns from "dns";
import { promisify } from "util";
import { alertSystem } from "./alert-system";
import { storage } from "../storage";

const resolveTxt = promisify(dns.resolveTxt);
const resolveMx = promisify(dns.resolveMx);

interface DnsPropagationResult {
  resolver: string;
  resolverName: string;
  status: "propagated" | "not_found" | "invalid" | "error";
  record?: string;
  error?: string;
}

interface DkimValidation {
  valid: boolean;
  keyStrength: "weak" | "acceptable" | "strong" | "unknown";
  keyBits?: number;
  issues: string[];
  record?: string;
}

interface DomainVerificationResult {
  domain: string;
  timestamp: Date;
  overall: "pass" | "warning" | "fail";
  mx: { exists: boolean; records: string[]; issues: string[] };
  spf: { exists: boolean; valid: boolean; record?: string; issues: string[] };
  dkim: DkimValidation & { propagation: DnsPropagationResult[] };
  dmarc: { exists: boolean; policy: string; record?: string; issues: string[] };
  readyForProduction: boolean;
}

const GLOBAL_RESOLVERS = [
  { ip: "8.8.8.8", name: "Google" },
  { ip: "1.1.1.1", name: "Cloudflare" },
  { ip: "208.67.222.222", name: "OpenDNS" },
  { ip: "9.9.9.9", name: "Quad9" },
];

export class DnsMonitorService {
  async checkDkimPropagation(domain: string, selector: string): Promise<DnsPropagationResult[]> {
    const dkimQuery = `${selector}._domainkey.${domain}`;
    const results: DnsPropagationResult[] = [];

    for (const resolver of GLOBAL_RESOLVERS) {
      try {
        dns.setServers([resolver.ip]);
        const records = await resolveTxt(dkimQuery);
        const record = records.flat().join("");

        if (record.includes("v=DKIM1") && record.includes("p=")) {
          results.push({
            resolver: resolver.ip,
            resolverName: resolver.name,
            status: "propagated",
            record,
          });
        } else {
          results.push({
            resolver: resolver.ip,
            resolverName: resolver.name,
            status: "invalid",
            record,
            error: "Record found but missing required DKIM1 or public key",
          });
        }
      } catch (error) {
        results.push({
          resolver: resolver.ip,
          resolverName: resolver.name,
          status: error instanceof Error && error.message.includes("ENOTFOUND") ? "not_found" : "error",
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }

    dns.setServers(["8.8.8.8"]);
    return results;
  }

  validateDkimKeyStrength(record: string): DkimValidation {
    const issues: string[] = [];
    let keyStrength: "weak" | "acceptable" | "strong" | "unknown" = "unknown";
    let keyBits: number | undefined;

    if (!record.includes("v=DKIM1")) {
      issues.push("Missing DKIM version (v=DKIM1)");
    }

    const keyMatch = record.match(/p=([A-Za-z0-9+/=]+)/);
    if (!keyMatch) {
      issues.push("Missing public key (p=)");
      return { valid: false, keyStrength: "unknown", issues, record };
    }

    const publicKeyBase64 = keyMatch[1];
    const keyLength = publicKeyBase64.length;
    
    if (keyLength < 180) {
      keyBits = 512;
      keyStrength = "weak";
      issues.push("CRITICAL: Key appears to be 512-bit or less - extremely weak");
    } else if (keyLength < 220) {
      keyBits = 1024;
      keyStrength = "weak";
      issues.push("WARNING: Key appears to be 1024-bit - below 2026 enterprise standards");
    } else if (keyLength < 400) {
      keyBits = 2048;
      keyStrength = "acceptable";
    } else {
      keyBits = 4096;
      keyStrength = "strong";
    }

    if (keyStrength === "weak") {
      issues.push("2026 standards require minimum 2048-bit RSA keys");
    }

    return {
      valid: issues.length === 0 || keyStrength !== "weak",
      keyStrength,
      keyBits,
      issues,
      record,
    };
  }

  async checkMxRecords(domain: string): Promise<{ exists: boolean; records: string[]; issues: string[] }> {
    const issues: string[] = [];
    try {
      const mxRecords = await resolveMx(domain);
      const records = mxRecords.map(mx => `${mx.priority} ${mx.exchange}`);
      
      if (records.length === 0) {
        issues.push("No MX records found - domain cannot receive email");
      }
      
      return { exists: records.length > 0, records, issues };
    } catch (error) {
      issues.push(`MX lookup failed: ${error instanceof Error ? error.message : "Unknown error"}`);
      return { exists: false, records: [], issues };
    }
  }

  async checkSpfRecord(domain: string): Promise<{ exists: boolean; valid: boolean; record?: string; issues: string[] }> {
    const issues: string[] = [];
    try {
      const records = await resolveTxt(domain);
      const spfRecord = records.flat().find(r => r.startsWith("v=spf1"));

      if (!spfRecord) {
        issues.push("No SPF record found");
        return { exists: false, valid: false, issues };
      }

      if (!spfRecord.includes("include:") && !spfRecord.includes("ip4:") && !spfRecord.includes("a:")) {
        issues.push("SPF record has no authorized senders");
      }

      if (!spfRecord.includes("-all") && !spfRecord.includes("~all")) {
        issues.push("SPF record should end with -all or ~all");
      }

      const lookupCount = (spfRecord.match(/include:/g) || []).length;
      if (lookupCount > 10) {
        issues.push(`Too many includes (${lookupCount}) - SPF has 10 lookup limit`);
      }

      return { exists: true, valid: issues.length === 0, record: spfRecord, issues };
    } catch (error) {
      issues.push(`SPF lookup failed: ${error instanceof Error ? error.message : "Unknown error"}`);
      return { exists: false, valid: false, issues };
    }
  }

  async checkDmarcRecord(domain: string): Promise<{ exists: boolean; policy: string; record?: string; issues: string[] }> {
    const issues: string[] = [];
    try {
      const records = await resolveTxt(`_dmarc.${domain}`);
      const dmarcRecord = records.flat().find(r => r.startsWith("v=DMARC1"));

      if (!dmarcRecord) {
        issues.push("No DMARC record found");
        return { exists: false, policy: "none", issues };
      }

      const policyMatch = dmarcRecord.match(/p=(\w+)/);
      const policy = policyMatch ? policyMatch[1] : "none";

      if (policy === "none") {
        issues.push("DMARC policy is 'none' - emails may still be delivered if authentication fails");
        issues.push("Consider moving to p=quarantine or p=reject after monitoring");
      }

      if (!dmarcRecord.includes("rua=")) {
        issues.push("No aggregate report address (rua=) configured");
      }

      return { exists: true, policy, record: dmarcRecord, issues };
    } catch (error) {
      issues.push(`DMARC lookup failed: ${error instanceof Error ? error.message : "Unknown error"}`);
      return { exists: false, policy: "none", issues };
    }
  }

  async verifyDomainComplete(domain: string, dkimSelector: string = "mail"): Promise<DomainVerificationResult> {
    const [mx, spf, dkimPropagation, dmarc] = await Promise.all([
      this.checkMxRecords(domain),
      this.checkSpfRecord(domain),
      this.checkDkimPropagation(domain, dkimSelector),
      this.checkDmarcRecord(domain),
    ]);

    const propagatedRecords = dkimPropagation.filter(r => r.status === "propagated");
    const dkimRecord = propagatedRecords[0]?.record || "";
    const dkimValidation = this.validateDkimKeyStrength(dkimRecord);

    const totalIssues = mx.issues.length + spf.issues.length + dkimValidation.issues.length + dmarc.issues.length;
    const criticalIssues = [
      !mx.exists,
      !spf.exists,
      propagatedRecords.length === 0,
      dkimValidation.keyStrength === "weak",
      !dmarc.exists,
    ].filter(Boolean).length;

    let overall: "pass" | "warning" | "fail" = "pass";
    if (criticalIssues > 0) overall = "fail";
    else if (totalIssues > 0) overall = "warning";

    const readyForProduction = 
      mx.exists &&
      spf.valid &&
      propagatedRecords.length >= 2 &&
      dkimValidation.keyStrength !== "weak" &&
      dmarc.exists &&
      dmarc.policy !== "none";

    return {
      domain,
      timestamp: new Date(),
      overall,
      mx,
      spf,
      dkim: {
        ...dkimValidation,
        propagation: dkimPropagation,
      },
      dmarc,
      readyForProduction,
    };
  }

  async monitorAllDomains(): Promise<{ domain: string; status: string; issues: number }[]> {
    const domains = await storage.getDomains();
    const results: { domain: string; status: string; issues: number }[] = [];

    for (const domain of domains) {
      try {
        const verification = await this.verifyDomainComplete(
          domain.domain,
          domain.dkimSelector || "mail"
        );

        const totalIssues = 
          verification.mx.issues.length +
          verification.spf.issues.length +
          verification.dkim.issues.length +
          verification.dmarc.issues.length;

        if (verification.dkim.keyStrength === "weak") {
          await alertSystem.sendAlert({
            type: "domain_reputation_drop",
            severity: "critical",
            title: "Weak DKIM Key Detected",
            message: `Domain ${domain.domain} has a weak DKIM key (${verification.dkim.keyBits || "unknown"}-bit). 2026 standards require minimum 2048-bit.`,
            resourceType: "domain",
            resourceId: domain.id,
            metadata: { keyBits: verification.dkim.keyBits },
            timestamp: new Date(),
          });
        }

        if (!verification.spf.exists || !verification.dmarc.exists) {
          await alertSystem.sendAlert({
            type: "rdns_failure",
            severity: "warning",
            title: "Missing Email Authentication Records",
            message: `Domain ${domain.domain} is missing ${!verification.spf.exists ? "SPF" : ""}${!verification.spf.exists && !verification.dmarc.exists ? " and " : ""}${!verification.dmarc.exists ? "DMARC" : ""} records`,
            resourceType: "domain",
            resourceId: domain.id,
            timestamp: new Date(),
          });
        }

        results.push({
          domain: domain.domain,
          status: verification.overall,
          issues: totalIssues,
        });
      } catch (error) {
        results.push({
          domain: domain.domain,
          status: "error",
          issues: 1,
        });
      }
    }

    return results;
  }
}

export const dnsMonitorService = new DnsMonitorService();
