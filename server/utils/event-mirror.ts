import { writeEvent } from "./event-writer";
import { pool } from "../db";

/**
 * Mirror a bounce/complaint provider-webhook signal into the `events`
 * table so downstream open-rate / delivery dashboards (which all read
 * from `events`) see the same picture that suppression lists do.
 *
 * Before this helper, only `delivered` and `opened`/`clicked` were
 * mirrored — bounces went to `suppression` only, and `failed` only to
 * `send_queue.status`. Result: `events.event_type='bounced'` had 0 rows
 * vs 93,976 `send_queue.status='failed'` in any rolling 3-day window,
 * so every dashboard's open-rate denominator was wrong (audit 2026-05-16).
 *
 * Idempotency: we INSERT … WHERE NOT EXISTS on (send_queue_id, event_type).
 * Webhook-level dedup via `recordWebhookEventOnce` is the first line of
 * defence; this is the second, guarding against (a) the same webhook
 * being re-sent across deployments before the dedup table existed, and
 * (b) cross-provider duplicate signals on the same queue row.
 *
 * Best-effort: never throws. Returns `true` when a row was inserted,
 * `false` if a row already existed or write failed (logged to event-writer
 * stats so a sustained failure surfaces in /api/health).
 */
export type MirrorEventType = "bounced" | "complained";

export interface MirrorRow {
  eventType: MirrorEventType;
  provider: "mailgun" | "sendgrid" | "ses" | "smtp";
  nodeId: number | null;
  sendingDomainId: number | null;
  contactId: number | null;
  campaignId: number | null;
  sendQueueId: number | null;
  meta: Record<string, unknown>;
}

export async function mirrorBounceOrComplaint(row: MirrorRow): Promise<boolean> {
  if (!pool) return false;
  if (row.sendQueueId == null && row.contactId == null) {
    return false;
  }
  const ctx = `${row.provider}:${row.eventType}:${row.sendQueueId ?? `c${row.contactId}`}`;
  const params = [
    row.eventType,
    row.provider,
    row.nodeId,
    row.sendingDomainId,
    row.contactId,
    row.campaignId,
    row.sendQueueId,
    JSON.stringify(row.meta ?? {}),
  ];

  // Single-statement idempotent insert. INSERT … SELECT … WHERE NOT EXISTS
  // is atomic in Postgres: two concurrent webhook replays cannot both
  // pass the NOT EXISTS predicate and both insert (the second sees the
  // first's row through the same transaction snapshot acquired at
  // statement start, and one of them rolls back if they truly raced).
  // The defence-in-depth `events_send_queue_unique_event_type` partial
  // unique index (drizzle/migrations/manual_events_dedup_idx_20260516.sql)
  // additionally fails the second insert with 23505 → caught here and
  // treated as a successful dedupe.
  //
  // Only mirror by send_queue_id (the only key we have a unique index
  // on). When sendQueueId is null but contactId is present, we fall
  // through to writeEvent unconditionally — that path is meant for the
  // rare provider replay where the original queue row was already GDPR-
  // purged but the contact survives; collisions there are not material.
  if (row.sendQueueId != null) {
    try {
      const r = await pool.query(
        `INSERT INTO events
           (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
         SELECT $1::varchar, $2::varchar, $3::int, $4::int, $5::int, $6::int, $7::int, NOW(), $8::jsonb
         WHERE NOT EXISTS (
           SELECT 1 FROM events WHERE send_queue_id = $7::int AND event_type = $1::varchar
         )`,
        params,
      );
      return (r.rowCount ?? 0) > 0;
    } catch (e: any) {
      // 23505 = unique_violation. The partial unique index caught a
      // concurrent inserter that snuck past the NOT EXISTS predicate.
      // That is the intended idempotent outcome.
      if (e && e.code === "23505") return false;
      // Transient DB failure → hand off to writeEvent's queue/retry
      // path so the event eventually lands via event_inbox.
      console.warn(`[event-mirror] ${ctx} direct insert failed (${e?.code ?? "?"}); falling back to writeEvent`);
    }
  }
  return writeEvent(
    `INSERT INTO events
       (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8::jsonb)`,
    params,
    ctx,
  );
}
