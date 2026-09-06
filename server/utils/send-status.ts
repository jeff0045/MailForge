/**
 * T-B5 (2026-05-05): Centralized "active sent" status definition.
 *
 * Background — the dashboard 47-vs-28961 bug:
 *   send_queue.status transitions roughly: queued → processing → sent → delivered.
 *   Webhooks (Mailgun, SendGrid, SES) canonicalize 'sent' → 'delivered' on
 *   confirmation. With ~99.8% delivery confirmation, a query that filters
 *   `status = 'sent'` only sees the tiny pre-confirmation slice and under-
 *   reports total sends by ~99.8%. That asymmetry produced openRate=2332%
 *   and the dashboard "47 sent today" reading when 28,961 had actually been
 *   sent.
 *
 * This module is the single source of truth for "which statuses count as
 * an outbound send that left this system". Every counter, KPI, rate
 * denominator, and reporting query MUST use these helpers — never inline
 * `eq(sendQueue.status, 'sent')` again.
 *
 * Status semantics:
 *   - 'sent'      → MTA accepted but no provider/webhook delivery confirmation yet
 *   - 'delivered' → provider confirmed delivery (Mailgun delivered, SES delivery)
 *   - 'bounced' / 'failed' / 'cancelled' → NOT counted as a successful send
 *   - 'queued' / 'processing' / 'deferred' → still in flight, NOT counted
 */

/**
 * Statuses that represent an email that successfully left MailForge.
 * Always use this constant for IN(...) clauses in send queries.
 */
export const ACTIVE_SENT_STATES = ["sent", "delivered"] as const;
export type ActiveSentState = typeof ACTIVE_SENT_STATES[number];

/**
 * For raw-SQL contexts that need a parenthesized SQL list literal.
 * Example: `WHERE status IN ${ACTIVE_SENT_STATES_SQL}`.
 */
export const ACTIVE_SENT_STATES_SQL = "('sent','delivered')";

/**
 * Predicate form for in-memory filtering of fetched rows.
 */
export function isActiveSent(status: string | null | undefined): boolean {
  return status === "sent" || status === "delivered";
}
