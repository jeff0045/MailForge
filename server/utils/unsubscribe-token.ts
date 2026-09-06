import crypto from "crypto";

// Audit W5 (no hardcoded secret in prod): the unsub-token HMAC key gates whether
// an attacker can forge any contact's one-click unsubscribe URL (list pollution /
// spam-complaint sabotage). A baked-in default key is public knowledge, so in
// production we REFUSE to start with it — UNSUBSCRIBE_SECRET (or SESSION_SECRET,
// which is already a required env) must be set. Dev keeps a clearly-marked
// throwaway so local runs still work.
function resolveUnsubSecret(): string {
  const configured = process.env.UNSUBSCRIBE_SECRET || process.env.SESSION_SECRET;
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "UNSUBSCRIBE_SECRET (or SESSION_SECRET) must be set in production — refusing to fall back to a hardcoded unsubscribe-token key",
    );
  }
  return "mailforge-unsub-DEV-ONLY-key-do-not-use-in-prod";
}
const UNSUB_SECRET = resolveUnsubSecret();

// Audit Wave-8 (2026-05-07): tokens were previously truncated to 16 hex chars
// (= 64 bits of HMAC entropy). RFC 2104 §5 requires ≥128 bits of truncated MAC,
// and 64 bits is brute-forceable for a determined attacker (~10^19 ops to forge
// any contact's unsub URL → list-pollution / spam-complaint sabotage).
//
// New tokens use the full 64-char (256-bit) SHA-256 digest. Verify accepts
// either the full digest OR the legacy 16-char prefix so emails already in
// recipients' inboxes (sent before this change) keep working. Legacy
// acceptance is logged via stats so we can flip the kill-switch once the
// 30-day open-rate decay window has elapsed.
const LEGACY_TOKEN_LEN = 16;
const FULL_TOKEN_LEN = 64;

const stats = { fullTokenAccepted: 0, legacyTokenAccepted: 0, rejected: 0 };

function rawDigest(contactId: number, brandId?: number | null): string {
  const data = brandId ? `${contactId}:${brandId}` : `${contactId}`;
  return crypto.createHmac("sha256", UNSUB_SECRET).update(data).digest("hex");
}

export function generateUnsubscribeToken(contactId: number, brandId?: number | null): string {
  return rawDigest(contactId, brandId);
}

export function verifyUnsubscribeToken(token: string, contactId: number, brandId?: number | null): boolean {
  if (typeof token !== "string") {
    stats.rejected++;
    return false;
  }
  const t = token.trim().toLowerCase();
  // Reject anything that isn't pure lowercase hex of an accepted length —
  // protects timingSafeEqual from throwing on malformed input and prevents
  // length-side-channel ambiguity with Buffer.from("…", "hex") truncation.
  if (!/^[0-9a-f]+$/.test(t) || (t.length !== FULL_TOKEN_LEN && t.length !== LEGACY_TOKEN_LEN)) {
    stats.rejected++;
    return false;
  }
  const expectedFull = rawDigest(contactId, brandId);
  const expected = t.length === FULL_TOKEN_LEN ? expectedFull : expectedFull.slice(0, LEGACY_TOKEN_LEN);
  const a = Buffer.from(t, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length) {
    stats.rejected++;
    return false;
  }
  const ok = crypto.timingSafeEqual(a, b);
  if (!ok) {
    stats.rejected++;
    return false;
  }
  if (t.length === FULL_TOKEN_LEN) stats.fullTokenAccepted++;
  else stats.legacyTokenAccepted++;
  return true;
}

export function getUnsubscribeTokenStats() {
  return { ...stats };
}

export function __resetUnsubscribeTokenStatsForTests() {
  stats.fullTokenAccepted = 0;
  stats.legacyTokenAccepted = 0;
  stats.rejected = 0;
}
