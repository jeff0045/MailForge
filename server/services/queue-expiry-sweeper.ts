import { pool } from "../db";

const ENABLED = process.env.BRAIN_QUEUE_DAILY_CUTOFF_ENABLED === "true";
const DRY_RUN = process.env.BRAIN_QUEUE_DAILY_CUTOFF_DRY_RUN !== "false";
const CUTOFF_UTC = process.env.BRAIN_QUEUE_DAILY_CUTOFF_UTC || "23:30";
const SWEEP_TICK_MS = 5 * 60 * 1000;
const WINDOW_MIN = 30;
const BATCH_LIMIT = Number(process.env.BRAIN_QUEUE_DAILY_CUTOFF_BATCH || 5000);
const ADVISORY_LOCK_KEY = 7421337193; // arbitrary fixed bigint, scoped to this sweeper

let intervalHandle: NodeJS.Timeout | null = null;
let lastSweepDayUtc = "";
let isSweeping = false;

interface SweepResult {
  scanned: number;
  expired: number;
  dryRun: boolean;
  cutoffUtc: string;
  dayUtc: string;
  batchesProcessed: number;
  drainedFully: boolean;
  byBrand: Record<string, number>;
  byAgeBucket: Record<string, number>;
  oldestAgeHours: number;
  callbackEnqueued: number;
  callbackSkippedNoUrl: number;
  errors: number;
  lockSkipped: boolean;
}

function parseCutoff(cutoff: string): { hh: number; mm: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(cutoff);
  if (!m) throw new Error(`Invalid BRAIN_QUEUE_DAILY_CUTOFF_UTC=${cutoff}, expected HH:MM`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error(`Invalid BRAIN_QUEUE_DAILY_CUTOFF_UTC=${cutoff}`);
  return { hh, mm };
}

export function isWithinSweepWindow(now: Date, cutoffUtc: string): boolean {
  const { hh, mm } = parseCutoff(cutoffUtc);
  const cutoffMin = hh * 60 + mm;
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  let diff = nowMin - cutoffMin;
  if (diff < -720) diff += 1440;
  if (diff > 720) diff -= 1440;
  return diff >= 0 && diff <= WINDOW_MIN;
}

function bucketAge(hours: number): string {
  if (hours < 6) return "<6h";
  if (hours < 12) return "6-12h";
  if (hours < 24) return "12-24h";
  if (hours < 48) return "24-48h";
  return ">48h";
}

interface CandidateRow {
  id: number;
  campaign_id: number | null;
  contact_id: string | null;
  node_id: number | null;
  sending_domain_id: number | null;
  correlation_id: string | null;
  brain_payload: any;
  created_at: Date;
}

async function processBatch(
  candidates: CandidateRow[],
  errMsg: string,
  dayUtcStr: string,
  result: SweepResult,
  nowMs: number,
): Promise<void> {
  for (const r of candidates) {
    const brand = String(r.brain_payload?.metadata?.brandId ?? r.brain_payload?.brandId ?? "unknown");
    result.byBrand[brand] = (result.byBrand[brand] || 0) + 1;
    const ageH = (nowMs - new Date(r.created_at).getTime()) / 3_600_000;
    if (ageH > result.oldestAgeHours) result.oldestAgeHours = Math.round(ageH * 10) / 10;
    result.byAgeBucket[bucketAge(ageH)] = (result.byAgeBucket[bucketAge(ageH)] || 0) + 1;
  }
  result.scanned += candidates.length;
  if (result.dryRun) return;

  const callbackPayloadBase = { reason: "daily_matrix_cutoff", cutoffUtc: CUTOFF_UTC, dayUtc: dayUtcStr };

  // T-9.7 #5 (2026-05-07): hoist `pool.connect()` OUT of the per-row loop.
  // Previously this allocated a new pg connection PER ROW (BATCH_LIMIT=5000)
  // — under prod load that exhausted the 20-slot pool inside one tick and
  // starved every other worker. Now: ONE checkout per batch, BEGIN/COMMIT
  // still per row so a single bad row doesn't roll back the whole batch.
  // Defensive: if the per-row tx errors out we issue ROLLBACK and continue
  // on the SAME client (Postgres tolerates this — the next BEGIN starts
  // a fresh tx).
  const client = await pool.connect();
  try {
    for (const r of candidates) {
      try {
        await client.query("BEGIN");

        const upd = await client.query<{ id: number }>(
          `UPDATE send_queue SET status='expired', error=$1
           WHERE id=$2 AND status IN ('queued','deferred')
           RETURNING id`,
          [errMsg, r.id],
        );
        if (upd.rows.length === 0) {
          await client.query("ROLLBACK");
          continue;
        }

        await client.query(
          `INSERT INTO events (event_type, provider, node_id, sending_domain_id, contact_id, campaign_id, send_queue_id, timestamp, meta)
           VALUES ('expired','mailforge',$1,$2,$3,$4,$5,NOW(),$6)`,
          [
            r.node_id || null,
            r.sending_domain_id || null,
            r.contact_id ? Number(r.contact_id) : null,
            r.campaign_id || null,
            r.id,
            JSON.stringify(callbackPayloadBase),
          ],
        );

        const callbackUrl: string | undefined = r.brain_payload?.callbackUrl;
        if (callbackUrl) {
          await client.query(
            `INSERT INTO brain_callback_outbox (callback_url, event_type, correlation_id, payload, next_attempt_at)
             VALUES ($1,'expired',$2,$3,NOW())`,
            [
              callbackUrl,
              r.correlation_id,
              JSON.stringify({
                ...callbackPayloadBase,
                queueItemId: r.id,
                correlationId: r.correlation_id,
                campaignId: r.campaign_id,
                recipientEmail: r.brain_payload?.recipientEmail ?? null,
                createdAt: r.created_at,
                ageHours: Math.round(((nowMs - new Date(r.created_at).getTime()) / 3_600_000) * 10) / 10,
              }),
            ],
          );
          result.callbackEnqueued++;
        } else {
          result.callbackSkippedNoUrl++;
        }

        await client.query("COMMIT");
        result.expired++;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        result.errors++;
        console.error("[queue-expiry-sweeper] expire_failed", {
          id: r.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    client.release();
  }
}

export async function runQueueExpirySweep(opts: { dryRun: boolean; nowMs?: number }): Promise<SweepResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const today = new Date(nowMs);
  today.setUTCHours(0, 0, 0, 0);
  const dayUtcStr = today.toISOString().slice(0, 10);
  const errMsg = `Daily matrix cutoff: not sent before ${CUTOFF_UTC} UTC (Brain payload pushed ${dayUtcStr} or earlier)`;

  const result: SweepResult = {
    scanned: 0, expired: 0, dryRun: opts.dryRun, cutoffUtc: CUTOFF_UTC, dayUtc: dayUtcStr,
    batchesProcessed: 0, drainedFully: false,
    byBrand: {}, byAgeBucket: {}, oldestAgeHours: 0,
    callbackEnqueued: 0, callbackSkippedNoUrl: 0, errors: 0, lockSkipped: false,
  };

  const lockClient = await pool.connect();
  try {
    const lockRes = await lockClient.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock($1::bigint) AS acquired`,
      [ADVISORY_LOCK_KEY],
    );
    if (!lockRes.rows[0]?.acquired) {
      result.lockSkipped = true;
      return result;
    }

    while (true) {
      const candidates = await pool.query<CandidateRow>(
        `SELECT id, campaign_id, contact_id, node_id, sending_domain_id, correlation_id, brain_payload, created_at
         FROM send_queue
         WHERE status IN ('queued','deferred')
           AND source = 'brain_api'
           AND created_at < $1
         ORDER BY created_at ASC
         LIMIT $2`,
        [today, BATCH_LIMIT],
      );
      const rows = candidates.rows;
      if (rows.length === 0) {
        result.drainedFully = true;
        break;
      }

      result.batchesProcessed++;
      await processBatch(rows, errMsg, dayUtcStr, result, nowMs);

      // Dry-run: don't loop (avoid reading the same rows endlessly since we don't mutate).
      if (opts.dryRun) {
        result.drainedFully = rows.length < BATCH_LIMIT;
        break;
      }
      // Live mode: if this batch was short OR we hit too many errors, stop. Otherwise loop.
      if (rows.length < BATCH_LIMIT) {
        result.drainedFully = true;
        break;
      }
      if (result.errors > 0 && result.errors >= result.expired) {
        // Errors dominating successes — bail to avoid pathological loops
        break;
      }
    }
  } finally {
    try {
      await lockClient.query(`SELECT pg_advisory_unlock($1::bigint)`, [ADVISORY_LOCK_KEY]);
    } catch {}
    lockClient.release();
  }

  return result;
}

async function tick(): Promise<void> {
  if (isSweeping) return;
  const now = new Date();
  if (!isWithinSweepWindow(now, CUTOFF_UTC)) return;

  const dayKey = now.toISOString().slice(0, 10);
  if (dayKey === lastSweepDayUtc && !DRY_RUN) return;

  isSweeping = true;
  try {
    const result = await runQueueExpirySweep({ dryRun: DRY_RUN });
    if (result.scanned > 0 || !DRY_RUN || result.lockSkipped) {
      console.log(`[queue-expiry-sweeper] sweep_complete ${JSON.stringify(result)}`);
    }
    if (!DRY_RUN && result.drainedFully && result.errors === 0 && !result.lockSkipped) {
      lastSweepDayUtc = dayKey;
    }
  } catch (err) {
    console.error("[queue-expiry-sweeper] tick_error", err instanceof Error ? err.message : String(err));
  } finally {
    isSweeping = false;
  }
}

export function startQueueExpirySweeper(): void {
  if (!ENABLED) {
    console.log("[queue-expiry-sweeper] disabled (set BRAIN_QUEUE_DAILY_CUTOFF_ENABLED=true to enable)");
    return;
  }
  try {
    parseCutoff(CUTOFF_UTC);
  } catch (err) {
    console.error("[queue-expiry-sweeper] startup_failed", err instanceof Error ? err.message : String(err));
    return;
  }
  console.log(
    `[queue-expiry-sweeper] started cutoff=${CUTOFF_UTC} UTC dry_run=${DRY_RUN} window=±${WINDOW_MIN}min tick=${SWEEP_TICK_MS / 1000}s batch=${BATCH_LIMIT} advisory_lock=${ADVISORY_LOCK_KEY}`,
  );
  intervalHandle = setInterval(tick, SWEEP_TICK_MS);
  if (typeof intervalHandle.unref === "function") intervalHandle.unref();
}

export function stopQueueExpirySweeper(): void {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
  lastSweepDayUtc = "";
  isSweeping = false;
}

export function __resetForTests(): void {
  stopQueueExpirySweeper();
}
