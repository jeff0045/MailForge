const BRAIN_CALLBACK_MAX_RETRIES = 3;
const BRAIN_CALLBACK_TIMEOUT_MS = 5000;

// Lazy import to avoid circular deps during cold start
let _enqueue: ((url: string, type: string, payload: Record<string, unknown>, corr?: string | null) => Promise<number | null>) | null = null;
async function enqueue(url: string, type: string, payload: Record<string, unknown>, corr?: string | null): Promise<number | null> {
  if (!_enqueue) {
    const mod = await import("../services/callback-outbox-worker");
    _enqueue = mod.enqueueBrainCallback;
  }
  return _enqueue!(url, type, payload, corr);
}

/**
 * Audit Wave-7 F9 (2026-05-05): callbacks send `BRAIN_API_KEY` in the
 * X-API-Key header. If `callback_url` ever contained an attacker-controlled
 * host (corrupted DB row, mis-routed message, etc.), the key would leak.
 * We pin every callback to the configured BRAIN_URL host:port:protocol —
 * the path/query/hash of the original URL is preserved, but host/port
 * cannot be overridden by the queue row.
 */
function pinToBrain(target: URL, brainParsed: URL): string {
  // Force host/port/protocol to the configured Brain endpoint. This is the
  // BRAIN_API_KEY confused-deputy guard: even if the source URL's hostname
  // is attacker-controlled (or relative/protocol-relative — see catch path
  // below), the header is only sent to brainParsed.host.
  target.protocol = brainParsed.protocol;
  target.hostname = brainParsed.hostname;
  target.port = brainParsed.port;
  if (brainParsed.username) target.username = brainParsed.username;
  if (brainParsed.password) target.password = brainParsed.password;
  return target.toString();
}

export function resolveBrainCallbackUrl(callbackUrl: string): string {
  const brainUrl = process.env.BRAIN_URL || "http://localhost:5001";
  let brainParsed: URL;
  try {
    brainParsed = new URL(brainUrl);
  } catch {
    // BRAIN_URL malformed — fall through with original (will fail downstream)
    return callbackUrl;
  }

  let parsed: URL;
  try {
    parsed = new URL(callbackUrl);
  } catch {
    // Treat non-URL input as a path under BRAIN_URL.
    // ───────────────────────────────────────────────────────────────────────
    // Audit Wave-7 follow-up (architect HIGH-1, 2026-05-05): the previous
    // implementation returned `new URL(callbackUrl, brainUrl).toString()`
    // directly here — but a protocol-relative input like "//attacker.tld/x"
    // resolves to attacker.tld and bypasses the host pinning that the
    // success branch enforces. We now ALWAYS run the result through
    // `pinToBrain` so host/port/protocol are forcibly overwritten regardless
    // of whether the input was absolute, relative, or protocol-relative.
    // ───────────────────────────────────────────────────────────────────────
    try {
      const fallback = new URL(callbackUrl, brainUrl);
      return pinToBrain(fallback, brainParsed);
    } catch {
      return callbackUrl;
    }
  }

  return pinToBrain(parsed, brainParsed);
}

/**
 * Persists the callback to the outbox for guaranteed delivery with retry/backoff.
 * Survives MailForge restarts. Async non-blocking — caller does NOT await delivery.
 */
export async function notifyBrainCallback(callbackUrl: string, event: Record<string, any>): Promise<void> {
  // T-9.7 #4 (2026-05-07): wrap entire body so the 9 fire-and-forget call
  // sites in brain-queue-worker.ts (lines 355,386,410,465,866,911,939,980,1032)
  // can never produce an unhandledRejection. Two failure modes existed:
  //   (a) lazy `await import(...)` of callback-outbox-worker rejects on cold
  //       start (e.g. disk pressure)
  //   (b) `enqueue()` throws synchronously (e.g. DB pool exhausted before
  //       the INSERT can be issued)
  // Both previously bubbled past the `void notifyBrainCallback(...)` call site
  // straight to `process.on('unhandledRejection')`. Now they degrade to a
  // structured warn — outbox+fallback-fetch already loses the row in this
  // case, so the only difference is observability (and process stability).
  try {
    const resolvedUrl = resolveBrainCallbackUrl(callbackUrl);
    const eventType = event?.eventType || "unknown";
    const correlationId = event?.correlationId ?? null;
    const id = await enqueue(resolvedUrl, eventType, event, correlationId);
    if (id == null) {
    // Outbox enqueue failed — fall back to one synchronous best-effort attempt
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Source": "mailforge",
        "X-Event-Type": eventType,
      };
      if (process.env.BRAIN_API_KEY) headers["X-API-Key"] = process.env.BRAIN_API_KEY;
      await fetch(resolvedUrl, {
        method: "POST", headers, body: JSON.stringify(event),
        signal: AbortSignal.timeout(BRAIN_CALLBACK_TIMEOUT_MS),
      });
    } catch (err) {
      console.warn(`[Brain-Callback] outbox+fallback failed url=${resolvedUrl} type=${eventType}: ${err instanceof Error ? err.message : err}`);
    }
  }
  } catch (outerErr) {
    // T-9.7 #4: outermost guard — never let this reach unhandledRejection.
    console.warn(
      `[Brain-Callback] notifyBrainCallback fatal-but-suppressed url=${callbackUrl}: ${
        outerErr instanceof Error ? outerErr.message : String(outerErr)
      }`,
    );
  }
}

// Suppress unused-var warning for legacy constant kept for backward-compatible imports
void BRAIN_CALLBACK_MAX_RETRIES;
