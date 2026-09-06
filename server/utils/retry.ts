export interface RetryOptions {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
  retryableErrors?: string[];
  onRetry?: (attempt: number, error: Error, nextDelayMs: number) => void;
}

const DEFAULT_OPTIONS: RetryOptions = {
  maxAttempts: 3,
  initialDelayMs: 1000,
  maxDelayMs: 30000,
  backoffMultiplier: 2,
};

export async function withRetry<T>(
  operation: () => Promise<T>,
  options: Partial<RetryOptions> = {}
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let lastError: Error | null = null;
  let currentDelay = opts.initialDelayMs;

  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (opts.retryableErrors && opts.retryableErrors.length > 0) {
        const isRetryable = opts.retryableErrors.some(
          re => lastError!.message.includes(re) || lastError!.name.includes(re)
        );
        if (!isRetryable) {
          throw lastError;
        }
      }

      if (attempt === opts.maxAttempts) {
        break;
      }

      const jitter = Math.random() * 0.3 * currentDelay;
      const delayWithJitter = Math.min(currentDelay + jitter, opts.maxDelayMs);

      if (opts.onRetry) {
        opts.onRetry(attempt, lastError, delayWithJitter);
      } else {
        console.log(`[Retry] Attempt ${attempt}/${opts.maxAttempts} failed: ${lastError.message}. Retrying in ${Math.round(delayWithJitter)}ms...`);
      }

      await sleep(delayWithJitter);
      currentDelay = Math.min(currentDelay * opts.backoffMultiplier, opts.maxDelayMs);
    }
  }

  throw lastError || new Error("All retry attempts failed");
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export const RETRYABLE_NETWORK_ERRORS = [
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "socket hang up",
  "Connection refused",
  "Connection timed out",
  "Too many connections",
];

export const RETRYABLE_IMAP_ERRORS = [
  ...RETRYABLE_NETWORK_ERRORS,
  "AUTHENTICATIONFAILED",
  "Server unavailable",
  "Connection closed",
  "mailbox lock",
];

export const RETRYABLE_SMTP_ERRORS = [
  ...RETRYABLE_NETWORK_ERRORS,
  "421",
  "450",
  "451",
  "452",
  "temporary failure",
  "try again later",
  "service not available",
];
