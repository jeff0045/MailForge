/**
 * B-DISPATCH-1 (2026-05-22): single atomic source-of-truth for the
 * "mark queue-item delivered + bump campaigns.delivered_count" transition.
 *
 * Why this exists: prior to this module both `multi-node-processor.ts`
 * (modern hot path) and `email-sender.ts` (legacy /api/queue/process)
 * performed the queue flip and the campaign-counter bump as two
 * separate writes:
 *   1) storage.updateQueueItem(id, { status: 'delivered', delivered_at: now })
 *   2) pool.query(`UPDATE campaigns SET delivered_count = ... WHERE id = ?`)
 * A process crash, network blip, or PG timeout between (1) and (2) would
 * permanently desync `campaigns.delivered_count` from the actual queue
 * state — the exact same failure mode the webhook handlers fixed with
 * an atomic CTE (T-9.7 #3, see mailgun.ts:223). Eight months of running
 * the non-atomic pair on the dispatch path was a latent 99.9%-blocker.
 *
 * This module exposes ONE function. Side effects that are conceptually
 * independent — writing `events` rows, bumping `nodes.sent_today`,
 * bumping `sending_domains.sent_today` — stay in the caller. Reason:
 * those writes are best-effort observability and counters; folding them
 * into the same transaction would make a single failure block the whole
 * dispatch. The two writes inside the CTE are NOT independent — they
 * must be a single statement, full stop.
 *
 * Idempotency: the CTE filters `WHERE delivered_at IS NULL`. A re-call
 * (webhook replay, retry loop) returns rowsAffected=0 and skips the
 * campaign-counter bump — exactly matching the existing webhook-handler
 * idempotency contract. Callers should gate their event-writes and
 * counter bumps on `rowsAffected > 0` to preserve at-most-once semantics.
 *
 * Scope note: this function is the "delivered" terminal transition only.
 * Failure-path unification (currently divergent: email-sender retries 3x,
 * multi-node-processor fails immediately) is intentionally OUT OF SCOPE
 * for B-DISPATCH-1 and queued for B-DISPATCH-2. Same for the P4
 * "synthetic delivered on API-provider send-success" bug surfaced by
 * `check-prod-data-sanity.ts` — fixing that means API providers stop
 * flipping to 'delivered' synchronously and let the webhook do it, which
 * is a semantic change that touches multiple dashboards.
 */
import { pool } from "../db";

export interface DeliverySettlement {
  /** 1 if the row was settled by this call; 0 if it was already delivered (no-op). */
  rowsAffected: number;
  /** The campaign id read from the queue row (NULL if row was already delivered). */
  campaignId: number | null;
}

export interface FinalizeDeliveredOpts {
  queueItemId: number;
  /** Timestamp to stamp on delivered_at (and sent_at if currently NULL). Defaults to NOW(). */
  deliveredAt?: Date;
  /** If the row currently has no provider message id, stamp this one. */
  providerMessageId?: string | null;
  /**
   * If the row currently has no sending_domain_id, stamp this one. Closes
   * Bug A spillover (T-B1.5) for any caller migrating to the finalizer.
   */
  sendingDomainId?: number | null;
}

/**
 * Single atomic CTE: flips send_queue.status='delivered' AND bumps the
 * owning campaigns.delivered_count counter in one statement. Filters
 * `WHERE delivered_at IS NULL` so a duplicate call is a no-op (returns
 * rowsAffected=0).
 *
 * Mirrors the proven webhook handler pattern (`mailgun.ts:223`,
 * `sendgrid.ts`, `ses.ts`) so the dispatch path now uses the same
 * machinery as the inbound webhook path.
 *
 * Returns the row count and the campaign id from the UPDATE's RETURNING
 * clause so callers can branch:
 *   - rowsAffected === 0 → already settled (don't re-write events)
 *   - rowsAffected === 1 → fresh settlement (write 'sent' + 'delivered'
 *     events, bump counters)
 */
export async function finalizeDelivered(
  opts: FinalizeDeliveredOpts,
): Promise<DeliverySettlement> {
  const deliveredAt = opts.deliveredAt ?? new Date();
  const result = await pool.query(
    `WITH upd AS (
       UPDATE send_queue
          SET status = 'delivered',
              delivered_at = $2,
              sent_at = COALESCE(sent_at, $2),
              provider_message_id = COALESCE(provider_message_id, $3),
              sending_domain_id = COALESCE(sending_domain_id, $4)
        WHERE id = $1 AND delivered_at IS NULL
        RETURNING campaign_id
     ),
     camp AS (
       UPDATE campaigns
          SET delivered_count = COALESCE(delivered_count, 0) + 1
         FROM upd
        WHERE upd.campaign_id IS NOT NULL
          AND campaigns.id = upd.campaign_id
        RETURNING upd.campaign_id
     )
     SELECT campaign_id FROM upd`,
    [
      opts.queueItemId,
      deliveredAt,
      opts.providerMessageId ?? null,
      opts.sendingDomainId ?? null,
    ],
  );
  return {
    rowsAffected: result.rowCount ?? 0,
    campaignId: result.rows[0]?.campaign_id ?? null,
  };
}

// ---------------------------------------------------------------------------
// B-DISPATCH-1.1 (2026-05-22, follow-up to architect cross-verify):
// brain-queue-worker.ts was a THIRD dispatch caller missed by the original
// B-DISPATCH-1 sweep. Its success block at L882+ still ran a 3-write sequence
//   1) storage.updateQueueItem(id, { status, sentAt, deliveredAt, ... })
//   2) pool.query("UPDATE campaigns SET sent_count = ...")
//   3) pool.query("UPDATE campaigns SET delivered_count = ...")  (SMTP only)
// A crash between (1) and (2) leaks the same desync that the webhook handlers
// and the multi-node-processor / email-sender paths already eliminated.
//
// brain-queue-worker also bumps `campaigns.sent_count` — NOT just delivered —
// because Brain-pushed sends are accounted via the sent_count counter (the
// multi-node-processor / email-sender paths use a different accounting model
// and only need delivered_count, which is what `finalizeDelivered` above
// handles). This function unifies all three writes for the brain-queue path.
//
// Idempotency filter: `WHERE sent_at IS NULL`. A re-call (rare — the row was
// just claimed status='processing') returns rowsAffected=0 and skips the
// counter bumps. If SMTP and a webhook later delivers, the webhook's own
// `WHERE delivered_at IS NULL` CTE no-ops because we already stamped
// delivered_at here. End-to-end at-most-once across dispatch + webhook.
// ---------------------------------------------------------------------------

export interface FinalizeSentOpts {
  queueItemId: number;
  /** True for SMTP nodes: also flip status='delivered' + stamp delivered_at + bump campaigns.delivered_count. */
  alsoMarkDelivered?: boolean;
  /** Defaults to NOW(). */
  sentAt?: Date;
  nodeId?: number | null;
  providerMessageId?: string | null;
  providerName?: string | null;
  sendingDomainId?: number | null;
  /** Pass `(item.attempts || 0) + 1` to bump; pass undefined to leave the column alone. */
  attempts?: number;
}

export interface SentSettlement {
  /** 1 if this call flipped sent_at; 0 if the row was already sent (no-op). */
  rowsAffected: number;
  campaignId: number | null;
}

export async function finalizeSent(
  opts: FinalizeSentOpts,
): Promise<SentSettlement> {
  const sentAt = opts.sentAt ?? new Date();
  const alsoDelivered = opts.alsoMarkDelivered === true;
  const result = await pool.query(
    `WITH upd AS (
       UPDATE send_queue
          SET status = $2,
              sent_at = $3,
              delivered_at = CASE WHEN $4::bool THEN COALESCE(delivered_at, $3) ELSE delivered_at END,
              node_id = COALESCE(node_id, $5),
              provider_message_id = COALESCE(provider_message_id, $6),
              provider_name = COALESCE(provider_name, $7),
              sending_domain_id = COALESCE(sending_domain_id, $8),
              attempts = COALESCE($9, attempts)
        WHERE id = $1 AND sent_at IS NULL
        RETURNING campaign_id
     ),
     camp_sent AS (
       UPDATE campaigns
          SET sent_count = COALESCE(sent_count, 0) + 1
         FROM upd
        WHERE upd.campaign_id IS NOT NULL
          AND campaigns.id = upd.campaign_id
        RETURNING upd.campaign_id
     ),
     camp_delivered AS (
       UPDATE campaigns
          SET delivered_count = COALESCE(delivered_count, 0) + 1
         FROM upd
        WHERE $4::bool
          AND upd.campaign_id IS NOT NULL
          AND campaigns.id = upd.campaign_id
        RETURNING upd.campaign_id
     )
     SELECT campaign_id FROM upd`,
    [
      opts.queueItemId,
      alsoDelivered ? "delivered" : "sent",
      sentAt,
      alsoDelivered,
      opts.nodeId ?? null,
      opts.providerMessageId ?? null,
      opts.providerName ?? null,
      opts.sendingDomainId ?? null,
      opts.attempts ?? null,
    ],
  );
  return {
    rowsAffected: result.rowCount ?? 0,
    campaignId: result.rows[0]?.campaign_id ?? null,
  };
}
