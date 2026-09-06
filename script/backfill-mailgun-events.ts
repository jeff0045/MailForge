/**
 * Backfill Mailgun events that were lost while the webhook returned 403
 * (Task #3 fixed the signing key; until then every Mailgun POST was rejected
 * and the events table got no `delivered`/`opened`/`clicked`/`failed`/
 * `complained`/`unsubscribed` rows for Mailgun-routed sends).
 *
 * Strategy
 * --------
 * Mailgun retains raw events server-side for ~3 days on the free tier (longer
 * on paid plans). For each Mailgun-typed node we walk the Events API for a
 * caller-supplied [start, end) window and replay every event through the SAME
 * code path the live webhook uses:
 *
 *   1. recordWebhookEventOnce(provider="mailgun", providerEventId=event.id)
 *      → if the row already exists in webhook_events the event is skipped
 *        (idempotent — safe to re-run, safe to overlap windows).
 *   2. The handler-equivalent logic for the event type:
 *        delivered  → atomic CTE updates send_queue.delivered_at +
 *                     campaigns.delivered_count, then writeEvent('delivered').
 *        opened/clicked → writeEvent (no campaign-counter mutation, matches
 *                         server/api/webhooks/mailgun.ts which also does not
 *                         touch open_count/click_count from the webhook path).
 *        failed/perm    → safeAddSuppression('bounce').
 *        failed/temp    → storage.incrementSoftBounce → escalate to GSL once
 *                         the consecutive-soft threshold is hit.
 *        complained     → safeAddSuppression('complaint').
 *        unsubscribed   → safeAddSuppression('unsubscribed').
 *
 * Because every write goes through recordWebhookEventOnce + writeEvent +
 * the same atomic CTE, replaying the same window twice is a no-op.
 *
 * Usage
 * -----
 *   ALLOW_PROD_DB_FROM_DEV=true \
 *   MAILGUN_API_KEY=...   (or MAILGUN_EU_API_KEY=... for eu. domains) \
 *     npx tsx script/backfill-mailgun-events.ts \
 *       --start 2026-05-01T00:00:00Z \
 *       --end   2026-05-09T00:00:00Z \
 *       [--domain mg.example.com]   (repeatable; default = all type=mailgun nodes)
 *       [--region eu|us]            (override; default = inferred per-domain)
 *       [--api-key <key>]           (override env)
 *       [--dry-run]                 (fetch + dedup-check only, no writes)
 *       [--page-limit 300]          (Mailgun Events API max = 300)
 *       [--max-pages 0]             (0 = unbounded)
 */
import { pool } from "../server/db";
import { storage } from "../server/storage";
import { recordWebhookEventOnce } from "../server/utils/webhook-dedup";
import { initEventWriter, writeEvent, stopAndDrain, getEventWriterStats } from "../server/utils/event-writer";
import { createWebhookHelpers } from "../server/api/webhooks/shared";
import { SOFT_BOUNCE_ESCALATION_THRESHOLD } from "../server/utils/bounce-thresholds";

interface CliArgs {
  start: number;
  end: number;
  domains: string[];
  regionOverride?: "us" | "eu";
  apiKeyOverride?: string;
  dryRun: boolean;
  pageLimit: number;
  maxPages: number;
}

function parseArgs(): CliArgs {
  const argv = process.argv.slice(2);
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const getAll = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]);
    }
    return out;
  };
  const startStr = get("start");
  const endStr = get("end");
  if (!startStr) {
    console.error("missing --start <ISO8601>");
    process.exit(2);
  }
  const start = Date.parse(startStr);
  if (!Number.isFinite(start)) {
    console.error(`bad --start: ${startStr}`);
    process.exit(2);
  }
  const end = endStr ? Date.parse(endStr) : Date.now();
  if (!Number.isFinite(end)) {
    console.error(`bad --end: ${endStr}`);
    process.exit(2);
  }
  if (end <= start) {
    console.error("--end must be after --start");
    process.exit(2);
  }
  const region = get("region");
  if (region && region !== "us" && region !== "eu") {
    console.error(`bad --region: ${region}`);
    process.exit(2);
  }
  const parseBoundedInt = (raw: string | undefined, fallback: number, min: number, max: number, name: string): number => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
      console.error(`bad --${name}: ${raw} (must be integer in [${min}, ${max}])`);
      process.exit(2);
    }
    return n;
  };
  return {
    start: Math.floor(start / 1000),
    end: Math.floor(end / 1000),
    domains: getAll("domain"),
    regionOverride: region as "us" | "eu" | undefined,
    apiKeyOverride: get("api-key"),
    dryRun: argv.includes("--dry-run"),
    pageLimit: parseBoundedInt(get("page-limit"), 300, 1, 300, "page-limit"),
    maxPages: parseBoundedInt(get("max-pages"), 0, 0, 100_000, "max-pages"),
  };
}

interface MailgunTarget {
  nodeId: number | null;
  nodeName: string;
  rawHost: string; // includes potential `eu.` prefix
  domain: string;
  region: "us" | "eu";
  apiKey: string;
}

async function discoverTargets(args: CliArgs): Promise<MailgunTarget[]> {
  const { rows } = await pool.query<{
    id: number;
    name: string;
    host: string | null;
    api_key: string | null;
  }>(`SELECT id, name, host, api_key FROM nodes WHERE type='mailgun'`);

  const filterDomains = args.domains.length ? new Set(args.domains.map(d => d.toLowerCase())) : null;
  const targets: MailgunTarget[] = [];

  for (const r of rows) {
    if (!r.host) continue;
    const rawHost = r.host;
    const isEu = /^eu\./i.test(rawHost);
    const domain = rawHost.replace(/^eu\./i, "");
    if (filterDomains && !filterDomains.has(domain.toLowerCase())) continue;

    const region = args.regionOverride ?? (isEu ? "eu" : "us");
    let apiKey = args.apiKeyOverride;
    if (!apiKey && r.api_key) {
      apiKey = r.api_key.startsWith("ENV:")
        ? process.env[r.api_key.slice(4)]
        : r.api_key;
    }
    if (!apiKey) {
      apiKey = region === "eu"
        ? (process.env.MAILGUN_EU_API_KEY || process.env.MAILGUN_API_KEY)
        : process.env.MAILGUN_API_KEY;
    }
    if (!apiKey) {
      console.warn(`[skip] node id=${r.id} (${r.name}) domain=${domain}: no API key resolvable`);
      continue;
    }
    targets.push({ nodeId: r.id, nodeName: r.name, rawHost, domain, region, apiKey });
  }

  // Allow --domain to add an entry that has no matching node row (e.g.
  // operator passes a sub-domain that is configured only via env vars).
  if (filterDomains) {
    const seen = new Set(targets.map(t => t.domain.toLowerCase()));
    for (const d of filterDomains) {
      if (seen.has(d)) continue;
      const region = args.regionOverride ?? "us";
      const apiKey = args.apiKeyOverride
        ?? (region === "eu"
              ? (process.env.MAILGUN_EU_API_KEY || process.env.MAILGUN_API_KEY)
              : process.env.MAILGUN_API_KEY);
      if (!apiKey) {
        console.warn(`[skip] --domain ${d}: no API key resolvable`);
        continue;
      }
      targets.push({ nodeId: null, nodeName: `cli:${d}`, rawHost: d, domain: d, region, apiKey });
    }
  }
  return targets;
}

interface MailgunEventItem {
  id?: string;
  event?: string;
  timestamp?: number;
  recipient?: string;
  severity?: string;
  url?: string;
  message?: { headers?: Record<string, string> };
  "message-id"?: string;
  "delivery-status"?: { message?: string };
  [k: string]: unknown;
}

interface PerTargetCounters {
  fetched: number;
  duplicates: number;
  delivered_inserted: number;
  delivered_no_queue_match: number;
  delivered_already_marked: number;
  opened_inserted: number;
  clicked_inserted: number;
  open_click_no_queue_match: number;
  bounced_suppressed: number;
  bounced_existing: number;
  soft_bounce_tracked: number;
  soft_bounce_escalated: number;
  complained_suppressed: number;
  complained_existing: number;
  unsubscribed_suppressed: number;
  unsubscribed_existing: number;
  unhandled_event_type: Record<string, number>;
  errors: number;
}

function newCounters(): PerTargetCounters {
  return {
    fetched: 0,
    duplicates: 0,
    delivered_inserted: 0,
    delivered_no_queue_match: 0,
    delivered_already_marked: 0,
    opened_inserted: 0,
    clicked_inserted: 0,
    open_click_no_queue_match: 0,
    bounced_suppressed: 0,
    bounced_existing: 0,
    soft_bounce_tracked: 0,
    soft_bounce_escalated: 0,
    complained_suppressed: 0,
    complained_existing: 0,
    unsubscribed_suppressed: 0,
    unsubscribed_existing: 0,
    unhandled_event_type: {},
    errors: 0,
  };
}

async function findQueueItem(messageId: string): Promise<any | null> {
  const clean = messageId.replace(/^<|>$/g, "");
  return (
    (await storage.getQueueItemByProviderMessageId(clean)) ||
    (await storage.getQueueItemByProviderMessageId(`<${clean}>`)) ||
    (await storage.getQueueItemByProviderMessageId(messageId))
  );
}

async function processEvent(
  target: MailgunTarget,
  ev: MailgunEventItem,
  helpers: ReturnType<typeof createWebhookHelpers>,
  counters: PerTargetCounters,
  dryRun: boolean,
): Promise<void> {
  counters.fetched++;
  const eventType = ev.event || "unknown";
  const recipient = ev.recipient;
  const eventId = ev.id;
  if (!recipient) return; // matches webhook handler's 400 bail
  if (!eventId) {
    // Without an id we cannot dedup; in backfill mode we'd rather skip than
    // risk duplicate writes from successive runs. Count as error.
    counters.errors++;
    return;
  }

  if (dryRun) {
    // Dry-run still hits webhook_events to report dedup overlap so the
    // operator can size the actual backfill before writing anything.
    const r = await pool.query(
      `SELECT 1 FROM webhook_events WHERE provider='mailgun' AND provider_event_id=$1 LIMIT 1`,
      [String(eventId).slice(0, 255)],
    );
    if ((r.rowCount ?? 0) > 0) counters.duplicates++;
    return;
  }

  const dedup = await recordWebhookEventOnce({
    provider: "mailgun",
    providerEventId: eventId,
    eventType,
    rawPayload: ev as unknown as Record<string, unknown>,
  });
  if (!dedup.isNew) {
    counters.duplicates++;
    return;
  }

  try {
    if (eventType === "failed" && ev.severity === "permanent") {
      const added = await helpers.safeAddSuppression(recipient, "bounce", "mailgun-backfill");
      if (added) counters.bounced_suppressed++;
      else counters.bounced_existing++;
      return;
    }

    if (eventType === "failed" && ev.severity === "temporary") {
      const reason = ev["delivery-status"]?.message || "mailgun_temporary_failure";
      const tracking = await storage.incrementSoftBounce(recipient, reason);
      counters.soft_bounce_tracked++;
      if (tracking.consecutiveSoftBounces >= SOFT_BOUNCE_ESCALATION_THRESHOLD) {
        await storage.escalateBounceToGsl(recipient);
        counters.soft_bounce_escalated++;
      }
      return;
    }

    if (eventType === "complained") {
      const added = await helpers.safeAddSuppression(recipient, "complaint", "mailgun-backfill");
      if (added) counters.complained_suppressed++;
      else counters.complained_existing++;
      return;
    }

    if (eventType === "unsubscribed") {
      const added = await helpers.safeAddSuppression(recipient, "unsubscribed", "mailgun-backfill");
      if (added) counters.unsubscribed_suppressed++;
      else counters.unsubscribed_existing++;
      return;
    }

    if (eventType === "delivered") {
      const mgMessageId = ev.message?.headers?.["message-id"] || (ev["message-id"] as string | undefined);
      if (!mgMessageId) {
        counters.delivered_no_queue_match++;
        return;
      }
      const queueItem = await findQueueItem(mgMessageId);
      if (!queueItem) {
        counters.delivered_no_queue_match++;
        return;
      }
      if (queueItem.deliveredAt) {
        counters.delivered_already_marked++;
        return;
      }
      // Same atomic CTE the live webhook uses (server/api/webhooks/mailgun.ts:148).
      const upd = await pool.query(
        `WITH upd AS (
           UPDATE send_queue
              SET delivered_at = NOW(), status = 'delivered'
            WHERE id = $1 AND delivered_at IS NULL
            RETURNING campaign_id
         ),
         camp AS (
           UPDATE campaigns
              SET delivered_count = COALESCE(delivered_count, 0) + 1
             FROM upd
            WHERE campaigns.id = upd.campaign_id
            RETURNING upd.campaign_id
         )
         SELECT campaign_id FROM upd`,
        [queueItem.id],
      );
      if ((upd.rowCount ?? 0) === 0) {
        counters.delivered_already_marked++;
        return;
      }
      await writeEvent(
        `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
         VALUES ('delivered', 'mailgun', $1, $2, $3, $4, $5, NOW(), $6)`,
        [
          queueItem.nodeId || null,
          queueItem.sendingDomainId || null,
          queueItem.contactId || null,
          queueItem.campaignId || null,
          queueItem.id,
          JSON.stringify({ source: "mailgun_backfill", recipient }),
        ],
        `mailgun-backfill:delivered:${queueItem.id}`,
      );
      counters.delivered_inserted++;
      return;
    }

    if (eventType === "opened" || eventType === "clicked") {
      const mgMessageId = ev.message?.headers?.["message-id"] || (ev["message-id"] as string | undefined);
      if (!mgMessageId) {
        counters.open_click_no_queue_match++;
        return;
      }
      const queueItem = await findQueueItem(mgMessageId);
      if (!queueItem) {
        counters.open_click_no_queue_match++;
        return;
      }
      await writeEvent(
        `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
         VALUES ($1, 'mailgun', $2, $3, $4, $5, $6, NOW(), $7)`,
        [
          eventType,
          queueItem.nodeId || null,
          queueItem.sendingDomainId || null,
          queueItem.contactId || null,
          queueItem.campaignId || null,
          queueItem.id,
          JSON.stringify({ source: "mailgun_backfill", url: ev.url }),
        ],
        `mailgun-backfill:${eventType}:${queueItem.id}`,
      );
      if (eventType === "opened") counters.opened_inserted++;
      else counters.clicked_inserted++;
      return;
    }

    counters.unhandled_event_type[eventType] = (counters.unhandled_event_type[eventType] || 0) + 1;
  } catch (err) {
    counters.errors++;
    console.warn(
      `[backfill] event ${eventId} type=${eventType} recipient=${recipient}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function backfillTarget(target: MailgunTarget, args: CliArgs): Promise<PerTargetCounters> {
  const counters = newCounters();
  const helpers = createWebhookHelpers(storage);
  const baseUrl = target.region === "eu"
    ? "https://api.eu.mailgun.net/v3"
    : "https://api.mailgun.net/v3";
  const initial = new URL(`${baseUrl}/${encodeURIComponent(target.domain)}/events`);
  initial.searchParams.set("begin", String(args.start));
  initial.searchParams.set("end", String(args.end));
  initial.searchParams.set("ascending", "yes");
  initial.searchParams.set("limit", String(args.pageLimit));

  const auth = "Basic " + Buffer.from(`api:${target.apiKey}`).toString("base64");
  let nextUrl: string | null = initial.toString();
  let pageNo = 0;
  const seenCursors = new Set<string>();

  while (nextUrl) {
    pageNo++;
    if (args.maxPages > 0 && pageNo > args.maxPages) {
      console.log(`[${target.domain}] reached --max-pages=${args.maxPages}, stopping`);
      break;
    }
    if (seenCursors.has(nextUrl)) {
      console.log(`[${target.domain}] cursor repeated at page ${pageNo}, stopping (Mailgun returned a cycle)`);
      break;
    }
    seenCursors.add(nextUrl);
    let resp: Response;
    try {
      resp = await fetch(nextUrl, { headers: { Authorization: auth, Accept: "application/json" } });
    } catch (err) {
      counters.errors++;
      console.error(`[${target.domain}] fetch failed page ${pageNo}: ${err instanceof Error ? err.message : err}`);
      break;
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      console.error(`[${target.domain}] HTTP ${resp.status} on page ${pageNo}: ${body.slice(0, 200)}`);
      counters.errors++;
      break;
    }
    const json = (await resp.json()) as { items?: MailgunEventItem[]; paging?: { next?: string } };
    const items = json.items || [];
    if (items.length === 0) break;
    for (const ev of items) {
      await processEvent(target, ev, helpers, counters, args.dryRun);
    }
    console.log(
      `[${target.domain}] page ${pageNo}: ${items.length} events ` +
      `(running: fetched=${counters.fetched} dupes=${counters.duplicates} ` +
      `delivered+=${counters.delivered_inserted} opens+=${counters.opened_inserted} ` +
      `clicks+=${counters.clicked_inserted} bounces+=${counters.bounced_suppressed} ` +
      `errors=${counters.errors})`,
    );
    nextUrl = json.paging?.next || null;
    // Mailgun terminates pagination by returning the same `next` cursor with
    // an empty `items` array on the next call; the items.length===0 break
    // above handles that. Belt-and-braces: also stop if next === current.
  }

  return counters;
}

async function main() {
  const args = parseArgs();
  console.log(
    `[backfill] window ${new Date(args.start * 1000).toISOString()} → ${new Date(args.end * 1000).toISOString()} ` +
    `dryRun=${args.dryRun} pageLimit=${args.pageLimit} maxPages=${args.maxPages || "∞"}`,
  );

  initEventWriter(pool);

  const targets = await discoverTargets(args);
  if (targets.length === 0) {
    console.error("No Mailgun targets resolved (no type=mailgun nodes with API keys, and no --domain provided).");
    await pool.end();
    process.exit(1);
  }
  console.log(`[backfill] ${targets.length} target(s): ${targets.map(t => `${t.domain}(${t.region})`).join(", ")}`);

  const all: Record<string, PerTargetCounters> = {};
  for (const t of targets) {
    console.log(`\n=== ${t.domain} (region=${t.region}, node=${t.nodeName}) ===`);
    all[t.domain] = await backfillTarget(t, args);
  }

  // Drain the in-memory event-writer retry queue so we don't lose late retries.
  const remaining = await stopAndDrain(15_000);
  const writerStats = getEventWriterStats();

  console.log("\n=== SUMMARY ===");
  for (const [domain, c] of Object.entries(all)) {
    console.log(`\n[${domain}]`);
    console.log(JSON.stringify(c, null, 2));
  }
  console.log("\n[event-writer]");
  console.log(JSON.stringify({
    inserted: writerStats.inserted,
    enqueued: writerStats.enqueued,
    retried: writerStats.retried,
    dropped: writerStats.dropped,
    queueRemaining: remaining,
    lastError: writerStats.lastError,
  }, null, 2));

  await pool.end();
  if (remaining > 0 || Object.values(all).some(c => c.errors > 0)) {
    process.exit(3);
  }
}

main().catch(err => {
  console.error("[backfill] fatal:", err);
  process.exit(1);
});
