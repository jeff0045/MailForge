/**
 * Defensive subject-line generator.
 *
 * Many production payloads arrive with `renderedSubject` either missing,
 * empty, or — worse — set to the campaign *name* ("Escalation - Brasil777",
 * "Daily Matrix - Europa777"). Internal task names are spam-prone and tank
 * inbox placement. This module detects bad subjects and replaces them with
 * a curiosity-driven, value-first subject built from Brain metadata
 * (bonusPercentage, freeSpins, brand name, taskCategory).
 *
 * Pure function — no I/O, easy to unit-test.
 */

export interface SubjectInputs {
  /** Whatever subject the upstream pipeline currently has (may be null/empty/bad). */
  current?: string | null;
  /** Campaign name — used to detect bad placeholder subjects. */
  campaignName?: string | null;
  /** Brand display name (e.g. "Brasil777"). */
  brandName?: string | null;
  /** Brain metadata block, if available. */
  metadata?: Record<string, any> | null;
  /** Recipient email — used to vary subject by mailbox provider. */
  recipientEmail?: string | null;
}

export interface SubjectDecision {
  subject: string;
  /** Whether the original was rejected and a replacement was used. */
  replaced: boolean;
  /** Why the replacement happened (empty / placeholder / etc). */
  reason?: string;
}

const BAD_SUBJECT_PATTERNS: RegExp[] = [
  /^\s*$/,
  /^no\s+subject$/i,
  /^untitled$/i,
  /^test$/i,
  /^escalation\s*[-–—:]\s*\S+/i,
  /^daily\s+matrix\s*[-–—:]\s*\S+/i,
  /^\(no\s+subject\)$/i,
];

/** Hard upper bound for what we will pass to the SMTP layer.
 *  Anything longer is *truncated*, not replaced — long is not the same as bad. */
const SUBJECT_TRUNCATE_LEN = 200;

function looksLikeBadSubject(s: string | null | undefined, campaignName?: string | null): boolean {
  if (!s) return true;
  const trimmed = s.trim();
  if (!trimmed) return true;
  if (campaignName && trimmed.toLowerCase() === campaignName.trim().toLowerCase()) return true;
  return BAD_SUBJECT_PATTERNS.some(p => p.test(trimmed));
}

/**
 * Build a subject from Brain metadata. Uses the bonus / free-spins / brand
 * fields when present. Adds light variety so deduplication-aware ESPs don't
 * collapse identical subjects across batches.
 */
function buildFromMetadata(brand: string, metadata: Record<string, any> | null | undefined, recipient?: string | null): string {
  const md = metadata || {};
  const bonusPct = (md.bonusPercentage || md.bonus_percentage || md.bonus) as string | number | undefined;
  const freeSpins = (md.freeSpins || md.free_spins || md.fs) as string | number | undefined;
  const taskCat = (md.taskCategory || md.task_category || "") as string;

  const brandLabel = brand?.trim() || "Your account";

  // Variety pool — pick deterministically from a hash of recipient so the
  // same user keeps seeing roughly the same style, but the cohort is varied.
  const variants: string[] = [];

  if (bonusPct && freeSpins) {
    variants.push(
      `${bonusPct}% Bonus + ${freeSpins} Free Spins waiting at ${brandLabel}`,
      `Unlocked: ${bonusPct}% match + ${freeSpins} FS — claim today`,
      `Your ${brandLabel} reward: ${bonusPct}% + ${freeSpins} spins inside`,
    );
  } else if (bonusPct) {
    variants.push(
      `${bonusPct}% bonus credited to your ${brandLabel} account`,
      `A ${bonusPct}% match is sitting in your account`,
      `Activate your ${bonusPct}% reward at ${brandLabel}`,
    );
  } else if (freeSpins) {
    variants.push(
      `${freeSpins} free spins ready — claim now`,
      `Your ${freeSpins} free spins at ${brandLabel} expire soon`,
      `${brandLabel}: ${freeSpins} spins on the house`,
    );
  }

  if (/reactivat|sunset|win[-_ ]?back/i.test(taskCat)) {
    variants.push(
      `We miss you at ${brandLabel} — here's a comeback gift`,
      `${brandLabel}: a small token to welcome you back`,
    );
  }

  if (variants.length === 0) {
    variants.push(
      `Your ${brandLabel} bonus is ready`,
      `A reward is waiting in your ${brandLabel} account`,
      `${brandLabel}: open to claim your gift`,
    );
  }

  // Deterministic pick from recipient hash (so re-render stays stable)
  let hash = 0;
  const seed = recipient || `${Date.now()}`;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  const idx = Math.abs(hash) % variants.length;
  return variants[idx];
}

export function generateSubject(input: SubjectInputs): SubjectDecision {
  const current = input.current;
  if (!looksLikeBadSubject(current, input.campaignName)) {
    const trimmed = current!.trim();
    // Truncate overly long subjects rather than replacing them — many ESPs
    // soft-warn at >100 chars but legitimate marketing copy is fine.
    if (trimmed.length > SUBJECT_TRUNCATE_LEN) {
      return { subject: trimmed.slice(0, SUBJECT_TRUNCATE_LEN - 1) + "…", replaced: false };
    }
    return { subject: trimmed, replaced: false };
  }

  const brand = (input.brandName || "").trim();
  const replacement = buildFromMetadata(brand || "your account", input.metadata, input.recipientEmail);

  let reason = "empty";
  if (current && current.trim()) {
    if (input.campaignName && current.trim().toLowerCase() === input.campaignName.trim().toLowerCase()) {
      reason = "matches_campaign_name";
    } else {
      reason = "matches_bad_pattern";
    }
  }

  return { subject: replacement, replaced: true, reason };
}
