import { storage } from "../storage";

export type BounceCategory =
  | "hard_bounce"
  | "soft_bounce"
  | "mailbox_full"
  | "rate_limited"
  | "auth_failure"
  | "policy_block"
  | "spam_block"
  | "dns_failure"
  | "content_rejected"
  | "greylisted"
  | "unknown";

export interface BounceClassification {
  category: BounceCategory;
  code: number | null;
  shouldSuppress: boolean;
  shouldCooloffNode: boolean;
  shouldRetry: boolean;
  maxRetries: number;
  retryDelayMs: number;
  severity: "critical" | "high" | "medium" | "low";
  description: string;
}

interface BouncePattern {
  pattern: RegExp;
  category: BounceCategory;
  shouldSuppress: boolean;
  shouldCooloffNode: boolean;
  shouldRetry: boolean;
  maxRetries: number;
  severity: "critical" | "high" | "medium" | "low";
  description: string;
}

const BOUNCE_PATTERNS: BouncePattern[] = [
  { pattern: /550.*user.*unknown/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Mailbox does not exist" },
  { pattern: /550.*mailbox.*not.*found/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Mailbox not found" },
  { pattern: /550.*no.*such.*user/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "No such user" },
  { pattern: /550.*invalid.*recipient/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Invalid recipient" },
  { pattern: /550.*does.*not.*exist/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Address does not exist" },
  { pattern: /551/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "User not local" },
  { pattern: /553.*mailbox.*syntax/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Malformed address" },
  { pattern: /554.*delivery.*error/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Permanent delivery error" },
  { pattern: /550.*recipient.*rejected/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Recipient rejected" },
  { pattern: /550.*address.*rejected/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Address rejected" },
  { pattern: /550.*disabled/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Mailbox disabled" },
  { pattern: /550.*inactive/i, category: "hard_bounce", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Mailbox inactive" },

  { pattern: /552.*mailbox.*full/i, category: "mailbox_full", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 2, severity: "low", description: "Mailbox storage full" },
  { pattern: /452.*insufficient.*storage/i, category: "mailbox_full", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 2, severity: "low", description: "Insufficient storage" },
  { pattern: /mailbox.*full/i, category: "mailbox_full", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 2, severity: "low", description: "Mailbox full" },
  { pattern: /over.*quota/i, category: "mailbox_full", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 2, severity: "low", description: "Mailbox over quota" },

  { pattern: /421.*rate/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "ISP rate limiting" },
  { pattern: /421.*too many/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Too many connections" },
  { pattern: /429/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Rate limited" },
  { pattern: /452.*too many/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Too many recipients" },
  { pattern: /454.*throttl/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Throttled" },
  { pattern: /too many connections/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Connection limit exceeded" },

  { pattern: /relay access denied/i, category: "auth_failure", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "critical", description: "Relay access denied (server config issue)" },
  { pattern: /not allowed to relay/i, category: "auth_failure", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "critical", description: "Relay not allowed (server config issue)" },
  { pattern: /relay denied/i, category: "auth_failure", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "critical", description: "Relay denied (server config issue)" },

  { pattern: /535/i, category: "auth_failure", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Authentication failed" },
  { pattern: /534/i, category: "auth_failure", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Authentication required" },
  { pattern: /530.*auth/i, category: "auth_failure", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Authentication required" },

  { pattern: /550 5\.7\.515/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft 2026 bulk sender non-compliance (5.7.515)" },
  { pattern: /550 5\.7\.26/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft DMARC/SPF alignment failure (5.7.26)" },
  { pattern: /550 5\.7\.1.*not.*authorized/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Not authorized to send" },
  { pattern: /550 5\.7\.23/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft SPF validation failed (5.7.23)" },
  { pattern: /421 4\.7\.28/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Gmail rate limit for new sender (4.7.28)" },
  { pattern: /550 5\.7\.350/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft remote server authentication required" },
  { pattern: /550.*requires.*authentication/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Sender authentication required" },
  { pattern: /421.*RP-00[1-3]/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 5, severity: "medium", description: "Comcast rate limiting" },
  { pattern: /550.*BL000[0-9]/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "AT&T/Yahoo blocklist" },
  { pattern: /550.*DY-001/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Outlook dynamic IP block" },
  { pattern: /550.*SC-001/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft spam content block" },
  { pattern: /550.*OU-001/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft outbound relay block" },
  { pattern: /421.*VS1-IP/i, category: "rate_limited", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Microsoft Volume Sender IP throttle" },
  { pattern: /550.*policy/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 1, severity: "high", description: "Policy violation" },
  { pattern: /550.*denied/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 1, severity: "high", description: "Access denied" },
  { pattern: /554.*reject/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "Message rejected" },
  { pattern: /dmarc.*fail/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "critical", description: "DMARC failure" },
  { pattern: /spf.*fail/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "critical", description: "SPF failure" },
  { pattern: /dkim.*fail/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "critical", description: "DKIM failure" },
  { pattern: /ptr.*fail/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "PTR record failure" },
  { pattern: /reverse.*dns.*fail/i, category: "policy_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Reverse DNS lookup failed" },

  { pattern: /550.*spam/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Blocked as spam" },
  { pattern: /550.*blacklist/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "IP blacklisted" },
  { pattern: /550.*blocklist/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "IP blocklisted" },
  { pattern: /S3150/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Microsoft S3150 block" },
  { pattern: /JunkMail.*rejected/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Junk mail rejected" },
  { pattern: /reputation/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Reputation-based block" },
  { pattern: /RBL/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "RBL listed" },
  { pattern: /barracuda/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Barracuda block" },
  { pattern: /spamhaus/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Spamhaus block" },
  { pattern: /sorbs/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "SORBS block" },
  { pattern: /surbl/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "SURBL block" },
  { pattern: /uribl/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "URIBL block" },
  { pattern: /proofpoint/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Proofpoint block" },
  { pattern: /mimecast/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Mimecast block" },
  { pattern: /cloudmark/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Cloudmark block" },
  { pattern: /mail\.ru.*reject/i, category: "spam_block", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: false, maxRetries: 0, severity: "critical", description: "Mail.ru rejection" },

  { pattern: /421 4\.7\.\d+.*grey/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted by recipient server" },
  { pattern: /450 4\.7\.\d+.*grey/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted by recipient server" },
  { pattern: /greylisted/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted by recipient server" },
  { pattern: /greylist/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted by recipient server" },
  { pattern: /grey.*list/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted by recipient server" },
  { pattern: /421.*try again later/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted - try again later" },
  { pattern: /450.*try again later/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Greylisted - try again later" },
  { pattern: /421 4\.7\.[0-9]+/i, category: "greylisted", shouldSuppress: false, shouldCooloffNode: true, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Possible greylist (421 4.7.x)" },

  { pattern: /450.*dns/i, category: "dns_failure", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "medium", description: "DNS lookup failed" },
  { pattern: /no.*mx.*record/i, category: "dns_failure", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "No MX record found" },
  { pattern: /ENOTFOUND/i, category: "dns_failure", shouldSuppress: true, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "high", description: "DNS not found" },

  { pattern: /550.*content/i, category: "content_rejected", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "medium", description: "Content rejected" },
  { pattern: /552.*message.*size/i, category: "content_rejected", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: false, maxRetries: 0, severity: "low", description: "Message too large" },

  { pattern: /421/i, category: "soft_bounce", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "low", description: "Service temporarily unavailable" },
  { pattern: /450/i, category: "soft_bounce", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "low", description: "Mailbox busy" },
  { pattern: /451/i, category: "soft_bounce", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "low", description: "Local error in processing" },
  { pattern: /ECONNREFUSED/i, category: "soft_bounce", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Connection refused" },
  { pattern: /ETIMEDOUT/i, category: "soft_bounce", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Connection timed out" },
  { pattern: /ECONNRESET/i, category: "soft_bounce", shouldSuppress: false, shouldCooloffNode: false, shouldRetry: true, maxRetries: 3, severity: "medium", description: "Connection reset" },
];

const RETRY_DELAYS: Record<BounceCategory, number> = {
  hard_bounce: 0,
  soft_bounce: 300000,
  mailbox_full: 3600000,
  rate_limited: 60000,
  auth_failure: 0,
  policy_block: 1800000,
  spam_block: 0,
  dns_failure: 600000,
  content_rejected: 0,
  greylisted: 14400000,
  unknown: 300000,
};

export interface BounceStats {
  total: number;
  byCategory: Record<BounceCategory, number>;
  bySeverity: Record<string, number>;
  suppressions: number;
  retries: number;
  recentEvents: Array<{
    timestamp: Date;
    email: string;
    category: BounceCategory;
    code: number | null;
    description: string;
    nodeId: number;
  }>;
}

interface BounceEvent {
  timestamp: Date;
  email: string;
  category: BounceCategory;
  code: number | null;
  description: string;
  nodeId: number;
}

const bounceEventLog: BounceEvent[] = [];
const MAX_BOUNCE_LOG = 1000;
const bounceCategoryCounts: Record<BounceCategory, number> = {
  hard_bounce: 0,
  soft_bounce: 0,
  mailbox_full: 0,
  rate_limited: 0,
  auth_failure: 0,
  policy_block: 0,
  spam_block: 0,
  dns_failure: 0,
  content_rejected: 0,
  greylisted: 0,
  unknown: 0,
};

export class BounceClassifier {

  classify(errorMessage: string): BounceClassification {
    for (const p of BOUNCE_PATTERNS) {
      if (p.pattern.test(errorMessage)) {
        const codeMatch = errorMessage.match(/\b([45]\d{2})\b/);
        const code = codeMatch ? parseInt(codeMatch[1], 10) : null;

        return {
          category: p.category,
          code,
          shouldSuppress: p.shouldSuppress,
          shouldCooloffNode: p.shouldCooloffNode,
          shouldRetry: p.shouldRetry,
          maxRetries: p.maxRetries,
          retryDelayMs: RETRY_DELAYS[p.category],
          severity: p.severity,
          description: p.description,
        };
      }
    }

    const codeMatch = errorMessage.match(/\b([45]\d{2})\b/);
    const code = codeMatch ? parseInt(codeMatch[1], 10) : null;

    // RFC 3463 enhanced status code (X.Y.Z). The Y component (class) carries
    // the *semantic* failure category, which is far more reliable than the raw
    // 3-digit reply code for routing decisions. We extract only Y for failure
    // classes (X = 4 or 5).
    const enhMatch = errorMessage.match(/\b([45])\.(\d{1,3})\.(\d{1,3})\b/);
    const enhClass = enhMatch ? parseInt(enhMatch[2], 10) : null;

    if (code && code >= 500) {
      // Old behavior treated every 5xx as a permanent recipient failure and
      // immediately suppressed the address. That is overreach: 5.4.x (network),
      // 5.5.x (protocol), 5.6.x (content/media), and 5.7.x (security/policy)
      // are server- or sender-side, not recipient-permanent, and suppressing
      // on those silently shrinks the reachable list every time a relay
      // misbehaves. We now route based on RFC 3463 class when available.
      if (enhClass !== null) {
        switch (enhClass) {
          case 1: // 5.1.x — addressing (mailbox doesn't exist, recipient unknown)
          case 6: // 5.6.x — message content (treated as permanent only when paired with 5xx; 4.6.x falls to 4xx branch)
            return {
              category: "hard_bounce",
              code,
              shouldSuppress: true,
              shouldCooloffNode: false,
              shouldRetry: false,
              maxRetries: 0,
              retryDelayMs: 0,
              severity: "high",
              description: `Permanent recipient failure (${code} ${enhMatch![0]})`,
            };
          case 2: // 5.2.x — mailbox status (full / disabled). Disabled is permanent but uncertain at fallback level → conservative: do NOT suppress, retry once.
            return {
              category: "mailbox_full",
              code,
              shouldSuppress: false,
              shouldCooloffNode: false,
              shouldRetry: true,
              maxRetries: 2,
              retryDelayMs: RETRY_DELAYS.mailbox_full,
              severity: "low",
              description: `Mailbox status (${code} ${enhMatch![0]})`,
            };
          case 3: // 5.3.x — mail system (server-side capacity / config)
          case 4: // 5.4.x — network / routing (almost always transient)
          case 5: // 5.5.x — mail protocol
            return {
              category: "soft_bounce",
              code,
              shouldSuppress: false,
              shouldCooloffNode: enhClass === 4,
              shouldRetry: true,
              maxRetries: 3,
              retryDelayMs: RETRY_DELAYS.soft_bounce,
              severity: "medium",
              description: `Server-side transient failure (${code} ${enhMatch![0]})`,
            };
          case 7: // 5.7.x — security / policy (sender side; suppression is wrong target)
            return {
              category: "policy_block",
              code,
              shouldSuppress: false,
              shouldCooloffNode: true,
              shouldRetry: false,
              maxRetries: 0,
              retryDelayMs: RETRY_DELAYS.policy_block,
              severity: "critical",
              description: `Policy/security block (${code} ${enhMatch![0]})`,
            };
        }
      }

      // No enhanced code available — apply conservative defaults by 3-digit code.
      // Codes that are recipient-permanent in RFC 5321 §4.2.3:
      //   550, 551, 553 → hard bounce + suppress.
      // Codes that are server- or session-side (552 size, 554 generic, 555 syntax,
      //   556 domain doesn't accept mail) → don't auto-suppress.
      const isRecipientPermanent = code === 550 || code === 551 || code === 553;
      if (isRecipientPermanent) {
        return {
          category: "hard_bounce",
          code,
          shouldSuppress: true,
          shouldCooloffNode: false,
          shouldRetry: false,
          maxRetries: 0,
          retryDelayMs: 0,
          severity: "high",
          description: `Permanent recipient failure (${code})`,
        };
      }
      return {
        category: "hard_bounce",
        code,
        shouldSuppress: false,
        shouldCooloffNode: false,
        shouldRetry: false,
        maxRetries: 0,
        retryDelayMs: 0,
        severity: "high",
        description: `Permanent failure (${code}) — not auto-suppressed`,
      };
    }

    if (code && code >= 400) {
      return {
        category: "soft_bounce",
        code,
        shouldSuppress: false,
        shouldCooloffNode: false,
        shouldRetry: true,
        maxRetries: 3,
        retryDelayMs: RETRY_DELAYS.soft_bounce,
        severity: "low",
        description: `Temporary failure (${code})`,
      };
    }

    return {
      category: "unknown",
      code: null,
      shouldSuppress: false,
      shouldCooloffNode: false,
      shouldRetry: true,
      maxRetries: 2,
      retryDelayMs: RETRY_DELAYS.unknown,
      severity: "medium",
      description: "Unknown error",
    };
  }

  recordBounce(email: string, errorMessage: string, nodeId: number): BounceClassification {
    const classification = this.classify(errorMessage);

    bounceCategoryCounts[classification.category]++;

    const event: BounceEvent = {
      timestamp: new Date(),
      email,
      category: classification.category,
      code: classification.code,
      description: classification.description,
      nodeId,
    };
    bounceEventLog.push(event);
    if (bounceEventLog.length > MAX_BOUNCE_LOG) {
      bounceEventLog.shift();
    }

    console.log(`[bounce-classifier] ${email}: ${classification.category} (${classification.severity}) - ${classification.description} [code=${classification.code}]`);

    return classification;
  }

  getStats(): BounceStats {
    const total = Object.values(bounceCategoryCounts).reduce((s, v) => s + v, 0);

    const bySeverity: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const event of bounceEventLog) {
      const classification = this.classify("");
      bySeverity[classification.severity] = (bySeverity[classification.severity] || 0) + 1;
    }

    const suppressions = bounceCategoryCounts.hard_bounce + bounceCategoryCounts.dns_failure;
    const retries = bounceCategoryCounts.soft_bounce + bounceCategoryCounts.mailbox_full + bounceCategoryCounts.rate_limited;

    return {
      total,
      byCategory: { ...bounceCategoryCounts },
      bySeverity,
      suppressions,
      retries,
      recentEvents: bounceEventLog.slice(-50).map(e => ({
        timestamp: e.timestamp,
        email: e.email,
        category: e.category,
        code: e.code,
        description: e.description,
        nodeId: e.nodeId,
      })),
    };
  }

  getRecentByCategory(category: BounceCategory, limit: number = 20): BounceEvent[] {
    return bounceEventLog
      .filter(e => e.category === category)
      .slice(-limit);
  }

  calculateBounceRate(sentCount: number): {
    totalBounceRate: number;
    hardBounceRate: number;
    softBounceRate: number;
    spamBlockRate: number;
    isHealthy: boolean;
    warnings: string[];
  } {
    const total = Object.values(bounceCategoryCounts).reduce((s, v) => s + v, 0);
    if (sentCount === 0) {
      return { totalBounceRate: 0, hardBounceRate: 0, softBounceRate: 0, spamBlockRate: 0, isHealthy: true, warnings: [] };
    }

    const totalBounceRate = total / sentCount;
    const hardBounceRate = bounceCategoryCounts.hard_bounce / sentCount;
    const softBounceRate = bounceCategoryCounts.soft_bounce / sentCount;
    const spamBlockRate = bounceCategoryCounts.spam_block / sentCount;

    const warnings: string[] = [];
    if (totalBounceRate > 0.02) warnings.push(`Total bounce rate ${(totalBounceRate * 100).toFixed(1)}% exceeds 2% threshold`);
    if (hardBounceRate > 0.005) warnings.push(`Hard bounce rate ${(hardBounceRate * 100).toFixed(2)}% exceeds 0.5% threshold`);
    if (spamBlockRate > 0.001) warnings.push(`Spam block rate ${(spamBlockRate * 100).toFixed(3)}% indicates reputation issues`);

    return {
      totalBounceRate,
      hardBounceRate,
      softBounceRate,
      spamBlockRate,
      isHealthy: warnings.length === 0,
      warnings,
    };
  }

  resetStats(): void {
    for (const key of Object.keys(bounceCategoryCounts) as BounceCategory[]) {
      bounceCategoryCounts[key] = 0;
    }
    bounceEventLog.length = 0;
    console.log("[bounce-classifier] Stats reset");
  }
}

export const bounceClassifier = new BounceClassifier();
