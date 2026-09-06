import { storage } from "../storage";
import { alertSystem } from "./alert-system";
import type { Node } from "@shared/schema";
// B-AUDIT-2026-05-22 (round 3): hoisted from inside the BLACKLIST_SERVERS
// loop in checkBlacklists() (was `await import('dns').then(m => m.promises)`
// on every iteration × 8 servers × N IPs). Module-load resolution is
// effectively free; the inline dynamic import was forcing the JS engine
// to re-resolve a built-in module on every hot iteration.
import { promises as dnsPromises } from "dns";

/**
 * IP Reputation Monitoring Service
 * 
 * 2026 Best Practices:
 * - Monitor blacklist status across major providers
 * - Auto-pause IPs with high spam rates (>0.3%)
 * - Segregate transactional vs marketing streams
 * - Ensure PTR records are valid
 */

interface BlacklistResult {
  name: string;
  listed: boolean;
  listingUrl?: string;
}

interface ReputationCheck {
  ip: string;
  overallStatus: "clean" | "warning" | "blacklisted";
  blacklists: BlacklistResult[];
  spamRate: number;
  recommendations: string[];
  checkedAt: Date;
}

interface IPHealthScore {
  nodeId: number;
  ip: string;
  score: number; // 0-100
  status: "healthy" | "warning" | "critical" | "paused";
  factors: {
    blacklistStatus: number;
    bounceRate: number;
    complaintRate: number;
    deliveryRate: number;
    ptrValid: boolean;
  };
}

// Major blacklists to check
const BLACKLIST_SERVERS = [
  { name: "Spamhaus ZEN", server: "zen.spamhaus.org" },
  { name: "Barracuda", server: "b.barracudacentral.org" },
  { name: "SpamCop", server: "bl.spamcop.net" },
  { name: "SORBS", server: "dnsbl.sorbs.net" },
  { name: "UCEPROTECT L1", server: "dnsbl-1.uceprotect.net" },
  { name: "Composite BL", server: "cbl.abuseat.org" },
  { name: "PSBL", server: "psbl.surriel.com" },
  { name: "Invaluement", server: "invalidhelo.invaluement.com" },
];

// Thresholds for 2026 compliance
const REPUTATION_THRESHOLDS = {
  spamRatePause: 0.3,      // Pause IP if spam rate exceeds 0.3%
  spamRateWarning: 0.1,    // Warn at 0.1%
  bounceRatePause: 10,     // Pause at 10% bounce
  bounceRateWarning: 5,    // Warn at 5%
  complaintRatePause: 0.1, // Google's 0.1% limit
  minDeliveryRate: 90,     // Minimum 90% delivery
};

// When to add more IPs (from audit)
const SCALING_THRESHOLDS = {
  addSecondIP: 25000,      // Add 2nd IP at 25k/day
  segregateStreams: 10000, // Separate transactional/marketing at 10k
  warmupDays: 30,          // New IP warmup period
};

export class IPReputationService {
  /**
   * Check if an IP is listed on any blacklist
   * Uses DNS-based blacklist lookup
   */
  async checkBlacklists(ip: string): Promise<BlacklistResult[]> {
    const results: BlacklistResult[] = [];
    
    // Reverse the IP octets for DNSBL lookup
    const reversedIp = ip.split('.').reverse().join('.');
    
    for (const bl of BLACKLIST_SERVERS) {
      const query = `${reversedIp}.${bl.server}`;
      try {
        // DNS lookup - if it resolves, IP is listed
        await dnsPromises.resolve4(query);
        results.push({
          name: bl.name,
          listed: true,
          listingUrl: `https://www.${bl.server.replace('bl.', '').replace('dnsbl.', '')}/lookup?ip=${ip}`,
        });
      } catch {
        // DNS lookup failed = IP not listed
        results.push({
          name: bl.name,
          listed: false,
        });
      }
    }
    
    return results;
  }

  /**
   * Check PTR (reverse DNS) record for an IP
   */
  async checkPTR(ip: string): Promise<{ valid: boolean; hostname?: string; error?: string }> {
    try {
      const hostnames = await dnsPromises.reverse(ip);
      
      if (hostnames && hostnames.length > 0) {
        // Verify forward DNS matches
        const forwardAddresses = await dnsPromises.resolve4(hostnames[0]);
        const valid = forwardAddresses.includes(ip);
        
        return {
          valid,
          hostname: hostnames[0],
          error: valid ? undefined : "PTR hostname does not resolve back to this IP",
        };
      }
      
      return { valid: false, error: "No PTR record found" };
    } catch (error) {
      return { 
        valid: false, 
        error: error instanceof Error ? error.message : "PTR lookup failed" 
      };
    }
  }

  /**
   * Calculate spam/complaint rate for a node's IP
   */
  async calculateNodeMetrics(nodeId: number): Promise<{
    spamRate: number;
    bounceRate: number;
    complaintRate: number;
    deliveryRate: number;
    totalSent: number;
  }> {
    const events = await storage.getEvents();
    const nodeEvents = events.filter(e => e.nodeId === nodeId);
    
    // Look at last 7 days
    const last7Days = new Date();
    last7Days.setDate(last7Days.getDate() - 7);
    
    const recentEvents = nodeEvents.filter(e => 
      e.timestamp && new Date(e.timestamp) > last7Days
    );

    const sent = recentEvents.filter(e => e.eventType === "sent").length;
    const delivered = recentEvents.filter(e => e.eventType === "delivered").length;
    const bounced = recentEvents.filter(e => 
      e.eventType === "bounced" || e.eventType === "soft_bounced"
    ).length;
    const complaints = recentEvents.filter(e => e.eventType === "complained").length;
    const spam = recentEvents.filter(e => e.eventType === "spam").length;

    const total = sent || 1;
    const deliveredTotal = delivered || 1;

    return {
      spamRate: ((spam + complaints) / total) * 100,
      bounceRate: (bounced / total) * 100,
      complaintRate: (complaints / total) * 100,
      deliveryRate: (delivered / total) * 100,
      totalSent: sent,
    };
  }

  /**
   * Get comprehensive health score for a node's IP
   */
  async getIPHealthScore(nodeId: number): Promise<IPHealthScore | null> {
    const node = await storage.getNode(nodeId);
    if (!node || !node.host) return null;

    // Get IP from hostname or use direct IP
    let ip = node.host;
    if (!this.isValidIP(ip)) {
      try {
        const addresses = await dnsPromises.resolve4(ip);
        ip = addresses[0];
      } catch {
        // Can't resolve hostname
        return {
          nodeId,
          ip: node.host,
          score: 0,
          status: "critical",
          factors: {
            blacklistStatus: 0,
            bounceRate: 0,
            complaintRate: 0,
            deliveryRate: 0,
            ptrValid: false,
          },
        };
      }
    }

    // Check blacklists
    const blacklists = await this.checkBlacklists(ip);
    const listedCount = blacklists.filter(b => b.listed).length;
    const blacklistScore = Math.max(0, 100 - (listedCount * 20));

    // Check PTR
    const ptr = await this.checkPTR(ip);

    // Get metrics
    const metrics = await this.calculateNodeMetrics(nodeId);

    // Calculate individual factor scores (0-100)
    const bounceScore = Math.max(0, 100 - (metrics.bounceRate * 10));
    const complaintScore = Math.max(0, 100 - (metrics.complaintRate * 200)); // Complaints heavily penalized
    const deliveryScore = metrics.deliveryRate;

    // Calculate overall score
    const score = Math.round(
      (blacklistScore * 0.3) +
      (bounceScore * 0.2) +
      (complaintScore * 0.3) +
      (deliveryScore * 0.15) +
      (ptr.valid ? 5 : 0)
    );

    // Determine status
    let status: "healthy" | "warning" | "critical" | "paused" = "healthy";
    if (node.status === "disabled") {
      status = "paused";
    } else if (listedCount > 2 || metrics.complaintRate >= REPUTATION_THRESHOLDS.complaintRatePause) {
      status = "critical";
    } else if (listedCount > 0 || metrics.bounceRate >= REPUTATION_THRESHOLDS.bounceRateWarning) {
      status = "warning";
    }

    return {
      nodeId,
      ip,
      score,
      status,
      factors: {
        blacklistStatus: blacklistScore,
        bounceRate: metrics.bounceRate,
        complaintRate: metrics.complaintRate,
        deliveryRate: metrics.deliveryRate,
        ptrValid: ptr.valid,
      },
    };
  }

  /**
   * Full reputation check for an IP
   */
  async checkReputation(ip: string): Promise<ReputationCheck> {
    const blacklists = await this.checkBlacklists(ip);
    const listedOn = blacklists.filter(b => b.listed);
    
    const recommendations: string[] = [];
    let overallStatus: "clean" | "warning" | "blacklisted" = "clean";

    if (listedOn.length > 0) {
      overallStatus = listedOn.length > 2 ? "blacklisted" : "warning";
      recommendations.push(`Listed on ${listedOn.length} blacklist(s): ${listedOn.map(b => b.name).join(", ")}`);
      recommendations.push("Request delisting from each blacklist");
      recommendations.push("Review sending practices and list hygiene");
    }

    // Check PTR
    const ptr = await this.checkPTR(ip);
    if (!ptr.valid) {
      if (overallStatus === "clean") overallStatus = "warning";
      recommendations.push(`PTR record issue: ${ptr.error}`);
      recommendations.push("Configure reverse DNS to match your sending domain");
    }

    return {
      ip,
      overallStatus,
      blacklists,
      spamRate: 0, // Would need node context
      recommendations,
      checkedAt: new Date(),
    };
  }

  /**
   * Auto-pause node if metrics exceed thresholds
   */
  async enforceReputationPolicy(nodeId: number): Promise<{
    action: "none" | "warning" | "paused" | "drained";
    reason?: string;
  }> {
    const metrics = await this.calculateNodeMetrics(nodeId);
    const node = await storage.getNode(nodeId);
    
    if (!node) return { action: "none" };

    // Check blacklist status - CRITICAL: Auto-drain if blacklisted
    if (node.host && this.isValidIP(node.host)) {
      const blacklists = await this.checkBlacklists(node.host);
      const listedOn = blacklists.filter(bl => bl.listed);
      
      if (listedOn.length >= 2) {
        // Listed on 2+ blacklists - immediate drain and pause
        await storage.updateNode(nodeId, { status: "paused" }, { actor: "system:ip-reputation" });
        await alertSystem.sendAlert({
          type: "blacklist_detected",
          severity: "critical",
          title: "IP Blacklisted - Node Drained",
          message: `Node ${node.name} (${node.host}) listed on ${listedOn.length} blacklists - DRAINED`,
          resourceType: "node",
          resourceId: nodeId,
          metadata: { blacklists: listedOn.map(bl => bl.name) },
          timestamp: new Date(),
        });
        console.log(`[IPReputation] DRAINED node ${node.name}: Listed on ${listedOn.length} blacklists`);
        return {
          action: "drained",
          reason: `IP listed on ${listedOn.length} blacklists: ${listedOn.map(bl => bl.name).join(", ")}`,
        };
      } else if (listedOn.length === 1) {
        // Listed on 1 blacklist - warning with alert
        await alertSystem.sendAlert({
          type: "blacklist_detected",
          severity: "warning",
          title: "IP Blacklist Warning",
          message: `Node ${node.name} (${node.host}) listed on ${listedOn[0].name}`,
          resourceType: "node",
          resourceId: nodeId,
          metadata: { blacklist: listedOn[0].name },
          timestamp: new Date(),
        });
      }
    }

    // Check spam rate - most critical
    if (metrics.spamRate >= REPUTATION_THRESHOLDS.spamRatePause) {
      await storage.updateNode(nodeId, { status: "disabled" }, { actor: "system:ip-reputation" });
      console.log(`[IPReputation] Paused node ${node.name}: spam rate ${metrics.spamRate.toFixed(2)}% exceeds ${REPUTATION_THRESHOLDS.spamRatePause}%`);
      return {
        action: "paused",
        reason: `Spam rate ${metrics.spamRate.toFixed(2)}% exceeds ${REPUTATION_THRESHOLDS.spamRatePause}% threshold`,
      };
    }

    // Check complaint rate - Google's 0.1% limit
    if (metrics.complaintRate >= REPUTATION_THRESHOLDS.complaintRatePause) {
      await storage.updateNode(nodeId, { status: "disabled" }, { actor: "system:ip-reputation" });
      console.log(`[IPReputation] Paused node ${node.name}: complaint rate ${metrics.complaintRate.toFixed(3)}% exceeds Google's 0.1% limit`);
      return {
        action: "paused",
        reason: `Complaint rate ${metrics.complaintRate.toFixed(3)}% exceeds Google's 0.1% limit`,
      };
    }

    // Check bounce rate
    if (metrics.bounceRate >= REPUTATION_THRESHOLDS.bounceRatePause) {
      await storage.updateNode(nodeId, { status: "disabled" }, { actor: "system:ip-reputation" });
      console.log(`[IPReputation] Paused node ${node.name}: bounce rate ${metrics.bounceRate.toFixed(2)}% exceeds ${REPUTATION_THRESHOLDS.bounceRatePause}%`);
      return {
        action: "paused",
        reason: `Bounce rate ${metrics.bounceRate.toFixed(2)}% exceeds ${REPUTATION_THRESHOLDS.bounceRatePause}% threshold`,
      };
    }

    // Warning level
    if (
      metrics.spamRate >= REPUTATION_THRESHOLDS.spamRateWarning ||
      metrics.bounceRate >= REPUTATION_THRESHOLDS.bounceRateWarning
    ) {
      return {
        action: "warning",
        reason: `Elevated metrics: spam ${metrics.spamRate.toFixed(2)}%, bounce ${metrics.bounceRate.toFixed(2)}%`,
      };
    }

    return { action: "none" };
  }

  /**
   * Get scaling recommendations based on current volume
   */
  async getScalingRecommendations(): Promise<{
    currentDailyVolume: number;
    recommendations: string[];
    suggestedAction: "none" | "segregate_streams" | "add_ip" | "use_managed_provider";
  }> {
    const nodes = await storage.getNodes();
    const recommendations: string[] = [];
    
    // Calculate total daily volume
    let totalDaily = 0;
    for (const node of nodes) {
      const metrics = await this.calculateNodeMetrics(node.id);
      totalDaily += metrics.totalSent / 7; // Average daily from weekly
    }

    let suggestedAction: "none" | "segregate_streams" | "add_ip" | "use_managed_provider" = "none";

    if (totalDaily >= 200000) {
      suggestedAction = "use_managed_provider";
      recommendations.push("Volume exceeds 200k/day - consider using managed providers (AWS SES, SendGrid) for reliability");
      recommendations.push("Managed providers handle IP reputation, scaling, and compliance automatically");
    } else if (totalDaily >= SCALING_THRESHOLDS.addSecondIP) {
      suggestedAction = "add_ip";
      recommendations.push(`Volume (${Math.round(totalDaily)}/day) exceeds ${SCALING_THRESHOLDS.addSecondIP} - consider adding a second IP`);
      recommendations.push("New IPs require 30-day warmup period");
      recommendations.push("Never switch full traffic to a new IP on Day 1");
    } else if (totalDaily >= SCALING_THRESHOLDS.segregateStreams) {
      // Check if streams are already segregated
      const hasTransactional = nodes.some(n => n.name?.toLowerCase().includes("transactional"));
      const hasMarketing = nodes.some(n => n.name?.toLowerCase().includes("marketing"));
      
      if (!hasTransactional || !hasMarketing) {
        suggestedAction = "segregate_streams";
        recommendations.push("Consider separating transactional and marketing email streams");
        recommendations.push("Use different IPs for password resets/receipts vs bulk campaigns");
        recommendations.push("This creates a 'reputation firewall' to protect critical emails");
      }
    }

    if (totalDaily < 10000) {
      recommendations.push("Current volume is well within single IP capacity");
      recommendations.push("Focus on maintaining high engagement and low complaint rates");
    }

    return {
      currentDailyVolume: Math.round(totalDaily),
      recommendations,
      suggestedAction,
    };
  }

  /**
   * Run periodic reputation checks on all nodes
   */
  async runReputationScan(): Promise<{
    healthy: number;
    warning: number;
    critical: number;
    paused: number;
    results: IPHealthScore[];
  }> {
    const nodes = await storage.getNodes();
    const results: IPHealthScore[] = [];
    
    let healthy = 0;
    let warning = 0;
    let critical = 0;
    let paused = 0;

    for (const node of nodes) {
      const health = await this.getIPHealthScore(node.id);
      if (health) {
        results.push(health);
        
        switch (health.status) {
          case "healthy": healthy++; break;
          case "warning": warning++; break;
          case "critical": critical++; break;
          case "paused": paused++; break;
        }

        // Enforce policy
        await this.enforceReputationPolicy(node.id);
      }
    }

    console.log(`[IPReputation] Scan complete: ${healthy} healthy, ${warning} warning, ${critical} critical, ${paused} paused`);
    
    return { healthy, warning, critical, paused, results };
  }

  private isValidIP(ip: string): boolean {
    const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
    return ipv4Regex.test(ip);
  }
}

export const ipReputationService = new IPReputationService();
