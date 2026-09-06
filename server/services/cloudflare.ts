interface CloudflareConfig {
  apiToken: string;
  zoneId: string;
}

interface DnsRecord {
  id?: string;
  type: "TXT" | "CNAME" | "MX" | "A" | "AAAA";
  name: string;
  content: string;
  ttl?: number;
  priority?: number;
  proxied?: boolean;
}

interface CloudflareResponse<T> {
  success: boolean;
  errors: { code: number; message: string }[];
  messages: string[];
  result: T;
}

interface ZoneDetails {
  id: string;
  name: string;
  status: string;
  name_servers: string[];
}

export interface DnsRecordResult {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  created_on: string;
  modified_on: string;
}

export interface DkimConfig {
  selector: string;
  publicKey: string;
}

export interface DnsVerificationResult {
  domain: string;
  spf: { exists: boolean; valid: boolean; record?: string };
  dkim: { exists: boolean; valid: boolean; record?: string; selector?: string };
  dmarc: { exists: boolean; valid: boolean; record?: string };
}

export class CloudflareService {
  private baseUrl = "https://api.cloudflare.com/client/v4";

  private async makeRequest<T>(
    config: CloudflareConfig,
    endpoint: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
    body?: unknown
  ): Promise<CloudflareResponse<T>> {
    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      method,
      headers: {
        "Authorization": `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = await response.json() as CloudflareResponse<T>;
    
    if (!data.success) {
      const errorMsg = data.errors.map(e => e.message).join(", ");
      throw new Error(`Cloudflare API error: ${errorMsg}`);
    }

    return data;
  }

  async verifyConnection(config: CloudflareConfig): Promise<{ valid: boolean; zone?: ZoneDetails; error?: string }> {
    try {
      const response = await this.makeRequest<ZoneDetails>(
        config,
        `/zones/${config.zoneId}`
      );
      return { valid: true, zone: response.result };
    } catch (error) {
      return { 
        valid: false, 
        error: error instanceof Error ? error.message : "Failed to connect to Cloudflare"
      };
    }
  }

  async listDnsRecords(config: CloudflareConfig, type?: string, name?: string): Promise<DnsRecordResult[]> {
    let endpoint = `/zones/${config.zoneId}/dns_records`;
    const params = new URLSearchParams();
    if (type) params.append("type", type);
    if (name) params.append("name", name);
    if (params.toString()) endpoint += `?${params.toString()}`;

    const response = await this.makeRequest<DnsRecordResult[]>(config, endpoint);
    return response.result;
  }

  async createDnsRecord(config: CloudflareConfig, record: DnsRecord): Promise<DnsRecordResult> {
    const response = await this.makeRequest<DnsRecordResult>(
      config,
      `/zones/${config.zoneId}/dns_records`,
      "POST",
      {
        type: record.type,
        name: record.name,
        content: record.content,
        ttl: record.ttl || 3600,
        proxied: record.proxied || false,
        priority: record.priority,
      }
    );
    return response.result;
  }

  async updateDnsRecord(config: CloudflareConfig, recordId: string, record: DnsRecord): Promise<DnsRecordResult> {
    const response = await this.makeRequest<DnsRecordResult>(
      config,
      `/zones/${config.zoneId}/dns_records/${recordId}`,
      "PUT",
      {
        type: record.type,
        name: record.name,
        content: record.content,
        ttl: record.ttl || 3600,
        proxied: record.proxied || false,
        priority: record.priority,
      }
    );
    return response.result;
  }

  async deleteDnsRecord(config: CloudflareConfig, recordId: string): Promise<boolean> {
    await this.makeRequest<{ id: string }>(
      config,
      `/zones/${config.zoneId}/dns_records/${recordId}`,
      "DELETE"
    );
    return true;
  }

  async setupSpf(config: CloudflareConfig, domain: string, includes: string[] = [], ips: string[] = []): Promise<DnsRecordResult> {
    const includesPart = includes.map(i => `include:${i}`).join(" ");
    const ipsPart = ips.map(ip => ip.includes(":") ? `ip6:${ip}` : `ip4:${ip}`).join(" ");
    const spfContent = `v=spf1 ${includesPart} ${ipsPart} ~all`.replace(/\s+/g, " ").trim();
    
    const existing = await this.listDnsRecords(config, "TXT", domain);
    const spfRecord = existing.find(r => r.content.startsWith("v=spf1"));

    if (spfRecord) {
      return this.updateDnsRecord(config, spfRecord.id, {
        type: "TXT",
        name: domain,
        content: spfContent,
      });
    }

    return this.createDnsRecord(config, {
      type: "TXT",
      name: domain,
      content: spfContent,
    });
  }

  async setupDkim(config: CloudflareConfig, domain: string, dkimConfig: DkimConfig): Promise<DnsRecordResult> {
    const dkimName = `${dkimConfig.selector}._domainkey.${domain}`;
    const dkimContent = `v=DKIM1; h=sha256; k=rsa; p=${dkimConfig.publicKey}`;

    const existing = await this.listDnsRecords(config, "TXT", dkimName);
    
    if (existing.length > 0) {
      return this.updateDnsRecord(config, existing[0].id, {
        type: "TXT",
        name: dkimName,
        content: dkimContent,
      });
    }

    return this.createDnsRecord(config, {
      type: "TXT",
      name: dkimName,
      content: dkimContent,
    });
  }

  async setupDmarc(
    config: CloudflareConfig, 
    domain: string, 
    options: { policy?: "none" | "quarantine" | "reject"; rua?: string; ruf?: string; pct?: number } = {}
  ): Promise<DnsRecordResult> {
    const { policy = "none", rua, ruf, pct = 100 } = options;
    
    let dmarcContent = `v=DMARC1; p=${policy}; pct=${pct}`;
    if (rua) dmarcContent += `; rua=mailto:${rua}`;
    if (ruf) dmarcContent += `; ruf=mailto:${ruf}`;

    const dmarcName = `_dmarc.${domain}`;
    const existing = await this.listDnsRecords(config, "TXT", dmarcName);

    if (existing.length > 0) {
      return this.updateDnsRecord(config, existing[0].id, {
        type: "TXT",
        name: dmarcName,
        content: dmarcContent,
      });
    }

    return this.createDnsRecord(config, {
      type: "TXT",
      name: dmarcName,
      content: dmarcContent,
    });
  }

  async verifyDnsRecords(config: CloudflareConfig, domain: string): Promise<DnsVerificationResult> {
    const result: DnsVerificationResult = {
      domain,
      spf: { exists: false, valid: false },
      dkim: { exists: false, valid: false },
      dmarc: { exists: false, valid: false },
    };

    try {
      const allRecords = await this.listDnsRecords(config, "TXT");

      const spfRecord = allRecords.find(r => 
        r.name === domain && r.content.startsWith("v=spf1")
      );
      if (spfRecord) {
        result.spf = {
          exists: true,
          valid: spfRecord.content.includes("~all") || spfRecord.content.includes("-all"),
          record: spfRecord.content,
        };
      }

      const dkimRecord = allRecords.find(r => 
        r.name.includes("._domainkey.") && r.name.endsWith(domain) && r.content.startsWith("v=DKIM1")
      );
      if (dkimRecord) {
        const selectorMatch = dkimRecord.name.match(/^([^.]+)\._domainkey\./);
        result.dkim = {
          exists: true,
          valid: dkimRecord.content.includes("k=rsa") && dkimRecord.content.includes("p="),
          record: dkimRecord.content,
          selector: selectorMatch ? selectorMatch[1] : undefined,
        };
      }

      const dmarcRecord = allRecords.find(r => 
        r.name === `_dmarc.${domain}` && r.content.startsWith("v=DMARC1")
      );
      if (dmarcRecord) {
        result.dmarc = {
          exists: true,
          valid: dmarcRecord.content.includes("p="),
          record: dmarcRecord.content,
        };
      }

    } catch (error) {
      console.error("[Cloudflare] Error verifying DNS records:", error);
    }

    return result;
  }

  async setupAllRecords(
    config: CloudflareConfig,
    domain: string,
    options: {
      spfIncludes?: string[];
      dkim?: DkimConfig;
      dmarcPolicy?: "none" | "quarantine" | "reject";
      dmarcRua?: string;
    }
  ): Promise<{
    spf?: DnsRecordResult;
    dkim?: DnsRecordResult;
    dmarc?: DnsRecordResult;
    errors: string[];
  }> {
    const errors: string[] = [];
    let spf: DnsRecordResult | undefined;
    let dkim: DnsRecordResult | undefined;
    let dmarc: DnsRecordResult | undefined;

    try {
      spf = await this.setupSpf(config, domain, options.spfIncludes || []);
    } catch (error) {
      errors.push(`SPF: ${error instanceof Error ? error.message : "Unknown error"}`);
    }

    if (options.dkim) {
      try {
        dkim = await this.setupDkim(config, domain, options.dkim);
      } catch (error) {
        errors.push(`DKIM: ${error instanceof Error ? error.message : "Unknown error"}`);
      }
    }

    try {
      dmarc = await this.setupDmarc(config, domain, {
        policy: options.dmarcPolicy || "none",
        rua: options.dmarcRua,
      });
    } catch (error) {
      errors.push(`DMARC: ${error instanceof Error ? error.message : "Unknown error"}`);
    }

    return { spf, dkim, dmarc, errors };
  }
}

export const cloudflareService = new CloudflareService();
