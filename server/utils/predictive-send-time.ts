import { db } from "../db";
import { sql } from "drizzle-orm";

// Predictive per-user send time (env-gated, default OFF).
// When PREDICTIVE_SEND_TIME=true, the timezone-aware scheduler queues each
// contact at the local hour they have historically been most likely to
// genuinely engage (open-as-human OR click), instead of the single campaign
// sendTimeLocal. Contacts without enough signal fall back to the campaign hour,
// so the worst case is identical to today's behavior. With the flag OFF, none
// of this code path runs — prod behavior is byte-for-byte unchanged.

const DEFAULT_WINDOW_HOURS = 4;
const DEFAULT_MIN_EVENTS = 3;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h: engagement habits drift slowly
const MAX_CACHE_ENTRIES = 200000; // hard cap so a long-lived PM2 process can't grow unbounded

export function isPredictiveSendTimeEnabled(): boolean {
  return process.env.PREDICTIVE_SEND_TIME === "true";
}

export function getPredictiveWindowHours(): number {
  const raw = parseInt(process.env.PREDICTIVE_SEND_TIME_WINDOW || "", 10);
  return Number.isFinite(raw) && raw >= 0 && raw <= 12 ? raw : DEFAULT_WINDOW_HOURS;
}

function getMinEvents(): number {
  const raw = parseInt(process.env.PREDICTIVE_SEND_TIME_MIN_EVENTS || "", 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : DEFAULT_MIN_EVENTS;
}

export interface HourPrediction {
  hour: number; // modal genuine-engagement local hour (only meaningful when hasData)
  hasData: boolean; // true once the contact clears the MIN_EVENTS threshold
}

// Pure, DB-free selection so the decision logic is unit-testable in isolation.
// Picks the local hour with the most genuine-engagement events; ties resolve to
// the earlier hour (deterministic). Falls back to `fallbackHour` when the
// contact has fewer than `minEvents` total genuine events.
export function selectPreferredHour(
  hourCounts: Array<{ hour: number; count: number }>,
  minEvents: number,
  fallbackHour: number,
): HourPrediction {
  let total = 0;
  let bestHour = fallbackHour;
  let bestCount = -1;
  for (const { hour, count } of hourCounts) {
    total += count;
    if (count > bestCount || (count === bestCount && hour < bestHour)) {
      bestCount = count;
      bestHour = hour;
    }
  }
  if (total < minEvents) {
    return { hour: fallbackHour, hasData: false };
  }
  return { hour: bestHour, hasData: true };
}

interface CacheEntry {
  value: HourPrediction;
  expiresAt: number;
}
// Keyed by contactId + timezone + minEvents because a prediction is the modal
// LOCAL hour for a specific timezone — the same contact resolved under a
// different tz (or a changed MIN_EVENTS threshold) yields a different answer, so
// caching on contactId alone would serve a wrong-hour result across tz contexts.
const cache = new Map<string, CacheEntry>();

function cacheKey(contactId: number, tz: string, minEvents: number): string {
  return `${contactId}|${tz}|${minEvents}`;
}

// Test hook — never called in the hot path.
export function _clearPredictiveCache(): void {
  cache.clear();
}

// Batch-resolve the preferred local hour for a whole timezone cohort in one
// query. All contacts in a cohort share the SAME IANA timezone (the scheduler
// groups by it), so the UTC→local conversion is done once in SQL. `tz` is a
// validated IANA zone and is passed as a bound parameter (no string injection).
export async function getPredictedLocalHoursForContacts(
  contactIds: number[],
  tz: string,
  fallbackHour: number,
): Promise<Map<number, HourPrediction>> {
  const result = new Map<number, HourPrediction>();
  const minEvents = getMinEvents();

  const now = Date.now();
  const uncached: number[] = [];
  for (const id of contactIds) {
    if (!Number.isInteger(id)) continue; // defensive: only real contact ids reach the query
    const hit = cache.get(cacheKey(id, tz, minEvents));
    if (hit && hit.expiresAt > now) {
      result.set(id, hit.value);
    } else {
      uncached.push(id);
    }
  }
  if (uncached.length === 0) return result;

  // Genuine engagement only: clicks are always genuine; opens count only when
  // classified human (or, for legacy rows lacking openType, when not flagged as
  // a bot). This keeps MPP/bot opens from poisoning the learned send time —
  // the same filter the analytics layer uses.
  // Query in chunks: each id is bound as its own scalar parameter (no
  // string-built SQL), and chunking keeps the parameter count far below
  // Postgres's ~65k bind limit so a large timezone cohort can't blow the query.
  const byContact = new Map<number, Array<{ hour: number; count: number }>>();
  const ID_QUERY_CHUNK = 1000;
  for (let i = 0; i < uncached.length; i += ID_QUERY_CHUNK) {
    const chunk = uncached.slice(i, i + ID_QUERY_CHUNK);
    const idList = sql.join(
      chunk.map((id) => sql`${id}`),
      sql`, `,
    );
    const rows = await db.execute(sql`
      SELECT
        contact_id AS contact_id,
        EXTRACT(HOUR FROM timezone(${tz}, ("timestamp" AT TIME ZONE 'UTC')))::int AS hr,
        COUNT(*)::int AS cnt
      FROM events
      WHERE contact_id IN (${idList})
        AND (
          event_type = 'clicked'
          OR (
            event_type = 'opened'
            AND (
              (meta->>'openType') = 'human'
              OR ((meta->>'openType') IS NULL AND ((meta->>'isBot') IS NULL OR (meta->>'isBot')::text != 'true'))
            )
          )
        )
      GROUP BY contact_id, hr
    `);
    for (const row of result_rows(rows)) {
      const cid = Number(row.contact_id);
      const hour = Number(row.hr);
      const count = Number(row.cnt);
      if (!Number.isFinite(cid) || !Number.isFinite(hour)) continue;
      if (!byContact.has(cid)) byContact.set(cid, []);
      byContact.get(cid)!.push({ hour, count });
    }
  }

  const expiresAt = now + CACHE_TTL_MS;
  for (const id of uncached) {
    const counts = byContact.get(id) || [];
    const pred = selectPreferredHour(counts, minEvents, fallbackHour);
    cache.set(cacheKey(id, tz, minEvents), { value: pred, expiresAt });
    result.set(id, pred);
  }

  // Bound the cache for a long-lived PM2 process: only pay the full scan when we
  // actually exceed the cap. First drop expired entries; if still over, evict
  // oldest-inserted keys (Map preserves insertion order).
  if (cache.size > MAX_CACHE_ENTRIES) {
    for (const [k, v] of cache) {
      if (v.expiresAt <= now) cache.delete(k);
    }
    if (cache.size > MAX_CACHE_ENTRIES) {
      let toRemove = cache.size - MAX_CACHE_ENTRIES;
      for (const k of cache.keys()) {
        cache.delete(k);
        if (--toRemove <= 0) break;
      }
    }
  }

  return result;
}

function result_rows(r: unknown): any[] {
  const rows = (r as { rows?: unknown[] }).rows;
  return Array.isArray(rows) ? (rows as any[]) : [];
}

// ── Brain-path predictive scheduling (audit 2026-08-08) ─────────────────────
// The campaign scheduler already uses predictions; the Brain/escalation path
// (~70% of volume) sent immediately at whatever hour Brain pushed. These
// helpers let the /deliver intake stamp scheduled_send_time with the contact's
// learned engagement hour. Same env gate (PREDICTIVE_SEND_TIME=true) — with
// the flag OFF, behavior is byte-for-byte unchanged.
// Guard: script/test-brain-predictive-schedule.ts

const DEFAULT_MAX_DEFER_HOURS = 10;

export function getPredictiveMaxDeferHours(): number {
  const raw = parseInt(process.env.PREDICTIVE_MAX_DEFER_HOURS || "", 10);
  return Number.isFinite(raw) && raw >= 1 && raw <= 23 ? raw : DEFAULT_MAX_DEFER_HOURS;
}

// Pure: given the contact's preferred local hour and timezone, return when to
// send — or null meaning "send now" (already in the window, too far away, or
// the timezone is unusable). Never throws.
export function nextOccurrenceOfLocalHour(
  preferredHour: number,
  tz: string,
  now: Date = new Date(),
  maxDeferHours: number = getPredictiveMaxDeferHours(),
): Date | null {
  if (!Number.isInteger(preferredHour) || preferredHour < 0 || preferredHour > 23) return null;
  const localParts = getLocalHourMinute(tz, now);
  if (!localParts) return null; // invalid/unknown timezone → send now
  if (localParts.hour === preferredHour) return null; // already in the preferred hour
  // Minute-accurate delta to the top of the preferred LOCAL hour. This is
  // exact for every fixed offset including :30/:45 zones (architect review
  // 2026-08-08 — the previous UTC-minute truncation was 30min off in e.g.
  // Asia/Kolkata).
  const deltaMinutes =
    (preferredHour * 60 - (localParts.hour * 60 + localParts.minute) + 1440) % 1440;
  if (deltaMinutes === 0) return null;
  if (deltaMinutes > maxDeferHours * 60) return null; // too far out — don't sit on the email
  let target = new Date(now.getTime() - (now.getSeconds() * 1000 + now.getMilliseconds()) + deltaMinutes * 60_000);
  // DST correction: if a transition falls inside the interval, the local hour
  // at `target` won't equal preferredHour. Nudge once by the observed error;
  // if the hour STILL doesn't match (spring-forward skipped hour), send now
  // rather than schedule a wrong hour.
  const check = getLocalHourMinute(tz, target);
  if (!check) return null;
  if (check.hour !== preferredHour) {
    const errMinutes =
      ((preferredHour * 60 - (check.hour * 60 + check.minute) + 720) % 1440) - 720; // signed, nearest
    target = new Date(target.getTime() + errMinutes * 60_000);
    const recheck = getLocalHourMinute(tz, target);
    if (!recheck || recheck.hour !== preferredHour) return null;
    if (target.getTime() <= now.getTime() || target.getTime() - now.getTime() > maxDeferHours * 3_600_000) return null;
  }
  return target;
}

function getLocalHourMinute(tz: string, at: Date): { hour: number; minute: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: tz,
    }).formatToParts(at);
    const hour = Number(parts.find(p => p.type === "hour")?.value) % 24;
    const minute = Number(parts.find(p => p.type === "minute")?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return { hour, minute };
  } catch {
    return null;
  }
}

// One-contact convenience for the /deliver hot path. Returns null (send now)
// unless the flag is on, the contact has a timezone, and there is enough
// genuine-engagement history. Never throws — scheduling must not break intake.
export async function getPredictiveScheduleForContact(
  contactId: number,
  timezone: string | null | undefined,
  now: Date = new Date(),
): Promise<Date | null> {
  if (!isPredictiveSendTimeEnabled()) return null;
  if (!timezone) return null;
  try {
    const preds = await getPredictedLocalHoursForContacts([contactId], timezone, -1);
    const p = preds.get(contactId);
    if (!p || !p.hasData) return null;
    return nextOccurrenceOfLocalHour(p.hour, timezone, now);
  } catch {
    return null;
  }
}
