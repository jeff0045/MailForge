import * as crypto from "crypto";
import * as https from "https";

const CERT_CACHE = new Map<string, { pem: string; expires: number }>();
const CERT_CACHE_TTL_MS = 3600_000;
const CERT_FETCH_TIMEOUT_MS = 5000;
const SNS_CERT_URL_PATTERN = /^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?\/SimpleNotificationService-[a-f0-9]+\.pem$/;

const SIGNING_FIELDS: Record<string, string[]> = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  UnsubscribeConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
};

function buildSigningString(body: Record<string, any>): string {
  const type = body.Type as string;
  const fields = SIGNING_FIELDS[type];
  if (!fields) {
    throw new Error(`Unknown SNS message type: ${type}`);
  }
  const pairs: string[] = [];
  for (const field of fields) {
    if (body[field] !== undefined && body[field] !== null) {
      pairs.push(`${field}\n${body[field]}`);
    }
  }
  return pairs.join("\n") + "\n";
}

async function fetchCertificate(url: string): Promise<string> {
  const cached = CERT_CACHE.get(url);
  if (cached && cached.expires > Date.now()) {
    return cached.pem;
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Certificate fetch timeout")), CERT_FETCH_TIMEOUT_MS);

    https.get(url, (res) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        reject(new Error(`Certificate fetch failed: HTTP ${res.statusCode}`));
        res.resume();
        return;
      }
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        clearTimeout(timer);
        CERT_CACHE.set(url, { pem: data, expires: Date.now() + CERT_CACHE_TTL_MS });
        resolve(data);
      });
      res.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    }).on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// 2026-05-09: Replay window for SNS Timestamp field. Without this an
// attacker who captured a single valid SNS notification could replay it
// indefinitely (e.g. a "Bounce" event for a real customer email →
// permanent suppression). 15 min covers normal SNS clock skew + a couple
// of network retries while still being tight enough to limit replay.
const SNS_TIMESTAMP_MAX_AGE_MS = 15 * 60 * 1000;

export async function verifySnsSignature(body: Record<string, any>): Promise<{ valid: boolean; error?: string }> {
  try {
    if (!body.Type || !body.Signature || !body.SigningCertURL) {
      return { valid: false, error: "Missing required SNS fields (Type, Signature, SigningCertURL)" };
    }

    if (!SNS_CERT_URL_PATTERN.test(body.SigningCertURL)) {
      return { valid: false, error: `Invalid SigningCertURL domain: ${body.SigningCertURL}` };
    }

    // Replay-window check (after URL allowlist, before fetching the cert
    // — saves a network round-trip on stale payloads).
    if (typeof body.Timestamp === "string") {
      const tsMs = Date.parse(body.Timestamp);
      if (Number.isNaN(tsMs)) {
        return { valid: false, error: `Invalid SNS Timestamp: ${body.Timestamp}` };
      }
      const ageMs = Date.now() - tsMs;
      if (ageMs > SNS_TIMESTAMP_MAX_AGE_MS) {
        return { valid: false, error: `SNS Timestamp too old (${Math.round(ageMs / 1000)}s) — possible replay` };
      }
      if (ageMs < -SNS_TIMESTAMP_MAX_AGE_MS) {
        return { valid: false, error: `SNS Timestamp from future (${Math.round(-ageMs / 1000)}s) — clock skew or forgery` };
      }
    } else {
      return { valid: false, error: "SNS Timestamp missing — replay protection requires it" };
    }

    const signatureVersion = body.SignatureVersion || "1";
    if (signatureVersion !== "1" && signatureVersion !== "2") {
      return { valid: false, error: `Unsupported SignatureVersion: ${signatureVersion}` };
    }

    const signingString = buildSigningString(body);
    const pem = await fetchCertificate(body.SigningCertURL);

    const algorithm = signatureVersion === "2" ? "sha256" : "sha1";
    const verifier = crypto.createVerify(`RSA-${algorithm.toUpperCase()}`);
    verifier.update(signingString, "utf8");

    const signatureBuffer = Buffer.from(body.Signature, "base64");
    const isValid = verifier.verify(pem, signatureBuffer);

    if (!isValid) {
      return { valid: false, error: "SNS signature verification failed" };
    }

    return { valid: true };
  } catch (err) {
    return { valid: false, error: `SNS verification error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
