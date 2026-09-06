/**
 * Brain payload internal-consistency validator.
 *
 * Background (2026-05-06): Brain's template renderer occasionally ships
 * payloads where `metadata.freeSpins`, `renderedSubject`, and `renderedHtml`
 * disagree with each other (e.g. metadata + subject promise "100 Free Spins"
 * but body never mentions free spins; or body contains 3+ different match-%
 * figures from a confused template). MailForge cannot fix Brain's renderer,
 * but it CAN refuse to deliver internally-inconsistent payloads.
 *
 * Scope is intentionally narrow: we only check the payload AGAINST ITSELF,
 * never against external data (no bonus catalog cross-check — that table is
 * empty in MailForge's DB; the catalog lives inside Brain).
 *
 * Behavior is gated by env BRAIN_PAYLOAD_CONSISTENCY_MODE:
 *   - "off"     → validator disabled (no detection, no logs)
 *   - "log"     → detect & log, but ACCEPT the payload (default; safe roll-out)
 *   - "enforce" → detect & REJECT with 422 (set after observing log volume)
 */

export type ConsistencyMode = "off" | "log" | "enforce";

export function getConsistencyMode(): ConsistencyMode {
  const raw = (process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE || "log").toLowerCase();
  if (raw === "off" || raw === "log" || raw === "enforce") return raw;
  return "log";
}

export interface ConsistencyInput {
  renderedSubject?: string;
  renderedHtml?: string;
  metadata?: Record<string, string> | null | undefined;
}

export interface ConsistencyResult {
  ok: boolean;
  rule?: "freespins_promised_not_delivered" | "subject_freespins_not_in_body" | "body_multiple_match_percentages";
  reason?: string;
  details?: Record<string, unknown>;
}

const FREE_SPIN_PATTERNS: RegExp[] = [
  /\bfree\s*spin/i,            // English
  /\bfreispiel/i,              // German
  /\btours?\s*gratuit/i,       // French
  /\btiradas?\s*gratis/i,      // Spanish (es-ES)
  /\bgiros?\s*gratis/i,        // Spanish (es-LA) / Portuguese variants
  /\bgiri\s*gratis/i,          // Italian
  /\brodadas?\s*gr(a|á)tis/i,  // Portuguese
  /\bдармовых\s*враще/i,       // Russian (loose)
  /\bbezpłatn[ye]\s*spin/i,    // Polish
  /\bilmaisp(y|y)/i,           // Finnish (best-effort)
];

function bodyMentionsFreeSpins(html: string): boolean {
  return FREE_SPIN_PATTERNS.some((p) => p.test(html));
}

function subjectPromisesFreeSpins(subject: string): { promised: boolean; quantity?: number } {
  if (bodyMentionsFreeSpins(subject)) {
    // Try to extract a quantity ("100 Free Spins", "claim 50 free spins", etc.).
    const m = subject.match(/(\d{1,4})\s*(?:free\s*spin|freispiel|tours?\s*gratuit|tiradas?\s*gratis|giros?\s*gratis|giri\s*gratis|rodadas?\s*gr(?:a|á)tis)/i);
    return { promised: true, quantity: m ? parseInt(m[1], 10) : undefined };
  }
  return { promised: false };
}

/**
 * Decode the most common HTML entities so localized content (e.g. Portuguese
 * "gr&aacute;tis", numeric "&#225;tis") and tag-split keywords (e.g.
 * "free <b>spins</b>") aren't missed. Coverage is intentionally limited to
 * named entities relevant to our i18n bonus/free-spin vocabulary plus all
 * numeric entities — we don't need a full HTML5 entity table.
 */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  // Latin accents used in our bonus / free-spin terms (PT, ES, FR, DE)
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú",
  agrave: "à", egrave: "è", igrave: "ì", ograve: "ò", ugrave: "ù",
  Agrave: "À", Egrave: "È", Igrave: "Ì", Ograve: "Ò", Ugrave: "Ù",
  acirc: "â", ecirc: "ê", icirc: "î", ocirc: "ô", ucirc: "û",
  Acirc: "Â", Ecirc: "Ê", Icirc: "Î", Ocirc: "Ô", Ucirc: "Û",
  atilde: "ã", ntilde: "ñ", otilde: "õ",
  Atilde: "Ã", Ntilde: "Ñ", Otilde: "Õ",
  auml: "ä", euml: "ë", iuml: "ï", ouml: "ö", uuml: "ü",
  Auml: "Ä", Euml: "Ë", Iuml: "Ï", Ouml: "Ö", Uuml: "Ü",
  ccedil: "ç", Ccedil: "Ç",
  szlig: "ß",
  // Spaces / punctuation
  ensp: " ", emsp: " ", thinsp: " ", zwj: "", zwnj: "",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const n = parseInt(dec, 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => (NAMED_ENTITIES[name] !== undefined ? NAMED_ENTITIES[name] : m));
}

/**
 * Strip HTML tags and decode common entities so rule checks operate on
 * visible content only. Important: we replace tags with EMPTY string (not
 * space) so split keywords like "free <b>spins</b>" → "freespins" still
 * matches our `\s*` patterns; then we collapse whitespace as a separate pass
 * for the parts that came from text content with real spaces.
 *
 * Inline CSS like "width: 100%;" inside <style> is dropped before decoding to
 * avoid false-positives on Rule 3.
 */
function htmlToVisibleText(html: string): string {
  const stripped = html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(stripped).replace(/\s+/g, " ");
}

/**
 * Match-bonus percentages: numbers in {50..1000}% that appear within ~30 chars
 * of a bonus-context word (match, bonus, deposit, extra, boost, cashback,
 * bono, einzahlungs, dépôt). 100% counts only if it's clearly bonus-themed,
 * to avoid layout text like "100% trusted" or "100% safe".
 */
const BONUS_CTX = "match|bonus|deposit|extra|boost|cashback|reload|bono|bonificación|bonificacion|einzahlungs|einzahlung|dépôt|depot|depósito|deposito|recarga";
const MATCH_PCT_REGEX = new RegExp(
  `(?:(\\d{2,4})\\s*%[^.,;]{0,30}?(?:${BONUS_CTX})|(?:${BONUS_CTX})[^.,;]{0,30}?(\\d{2,4})\\s*%)`,
  "gi"
);

function distinctMatchPercentages(visibleText: string): number[] {
  const found = new Set<number>();
  for (const m of visibleText.matchAll(MATCH_PCT_REGEX)) {
    const v = parseInt(m[1] || m[2] || "", 10);
    if (Number.isFinite(v) && v >= 50 && v <= 1000) found.add(v);
  }
  return [...found].sort((a, b) => a - b);
}

export function checkBrainPayloadConsistency(input: ConsistencyInput): ConsistencyResult {
  const subject = (input.renderedSubject || "").trim();
  const htmlRaw = input.renderedHtml || "";
  if (!subject && !htmlRaw) return { ok: true };

  const visible = htmlToVisibleText(htmlRaw);
  const meta = input.metadata || {};

  // RULE 1: metadata.freeSpins > 0 but body does not mention free spins anywhere.
  // (The metadata is Brain's own assertion of what the email is offering — if the
  // rendered body doesn't deliver on it, the recipient gets a broken promise.)
  const fsRaw = meta.freeSpins;
  const fsNum = typeof fsRaw === "string" ? parseInt(fsRaw, 10) : NaN;
  if (Number.isFinite(fsNum) && fsNum > 0 && htmlRaw && !bodyMentionsFreeSpins(visible)) {
    return {
      ok: false,
      rule: "freespins_promised_not_delivered",
      reason: `metadata.freeSpins=${fsNum} but rendered body has no free-spin mention`,
      details: { freeSpins: fsNum, bodyLen: htmlRaw.length },
    };
  }

  // RULE 2: subject promises free spins but body doesn't mention them.
  const subj = subjectPromisesFreeSpins(subject);
  if (subj.promised && htmlRaw && !bodyMentionsFreeSpins(visible)) {
    return {
      ok: false,
      rule: "subject_freespins_not_in_body",
      reason: `subject promises free spins${subj.quantity ? ` (qty=${subj.quantity})` : ""} but rendered body has no free-spin mention`,
      details: { subjectQuantity: subj.quantity, bodyLen: htmlRaw.length },
    };
  }

  // RULE 3: body contains 3+ DISTINCT match-bonus percentages (e.g. mentions
  // "200% match" AND "300% bonus" AND "400% deposit" in the same email — a
  // strong signal Brain's template merged conflicting bonus offers).
  const pcts = distinctMatchPercentages(visible);
  if (pcts.length >= 3) {
    return {
      ok: false,
      rule: "body_multiple_match_percentages",
      reason: `rendered body contains ${pcts.length} distinct match-bonus percentages: ${pcts.map((p) => `${p}%`).join(", ")}`,
      details: { percentages: pcts },
    };
  }

  return { ok: true };
}
