/**
 * Regression test for P1 capacity-exhaustion deferral
 * (server/services/brain-queue-worker.ts `handleCapacityDeferral`).
 *
 * Locks in the contract:
 *  - mode=off → no DB mutation, returns 'fallthrough'
 *  - mode=log → no DB mutation, logs the hypothetical, returns 'fallthrough'
 *  - mode=enforce, fresh row → status stays 'queued', scheduled_send_time
 *    advances by computed backoff, brain_payload.deferState.capacityDeferCount
 *    increments, `attempts` is NOT touched.
 *  - mode=enforce, repeat → deferCount monotonic, backoff grows exponentially.
 *  - mode=enforce, row older than CAPACITY_DEFER_MAX_AGE_SECONDS → terminal
 *    'failed' with error containing 'capacity_expired'.
 *
 * Pre-P1 a row that hit "No sending domain available" was requeued without
 * bumping scheduled_send_time, picked up on the next ~1.5s poll, burned its
 * 10-attempt budget in ~30s and died. That single bug was responsible for
 * 22k+/day failed sends. This test must never regress.
 *
 * Uses prod DB via ALLOW_PROD_DB_FROM_DEV=true with isolated temp rows
 * (same pattern as concurrent-claims / webhook-replay / event-inbox tests).
 */
import { pool } from "../server/db";
import type { SendQueue } from "../shared/schema";

const TEST_TAG = `capdefer-${Date.now()}-${process.pid}`;
const createdIds: number[] = [];
let testCampaignId = 0;
let testContactId = 0;

async function pickFkPair(): Promise<void> {
  // send_queue has NOT NULL + FK on (campaign_id, contact_id). Copy any valid
  // pair from an existing live row so we satisfy both constraints without
  // mutating production data — our inserts are deleted in cleanup().
  const r = await pool.query<{ campaign_id: number; contact_id: number }>(
    `SELECT campaign_id, contact_id FROM send_queue
     WHERE campaign_id IS NOT NULL AND contact_id IS NOT NULL
     ORDER BY id DESC LIMIT 1`,
  );
  if (!r.rows[0]) throw new Error("no existing send_queue row to crib FK pair from");
  testCampaignId = r.rows[0].campaign_id;
  testContactId = r.rows[0].contact_id;
}

interface LogCall { level: string; event: string; data: any }
function mkLog(): { info: any; warn: any; error: any; calls: LogCall[] } {
  const calls: LogCall[] = [];
  return {
    calls,
    info: (event: string, data: any) => calls.push({ level: "info", event, data }),
    warn: (event: string, data: any) => calls.push({ level: "warn", event, data }),
    error: (event: string, data: any) => calls.push({ level: "error", event, data }),
  };
}

async function insertTestRow(opts: {
  ageMinutes?: number;
  deferState?: { capacityDeferCount: number; lastDeferAt: string; lastDeferReason: string };
  attempts?: number;
} = {}): Promise<{ id: number; row: SendQueue }> {
  const ageMin = opts.ageMinutes ?? 0;
  const payload: any = {
    recipientEmail: `${TEST_TAG}-${createdIds.length}@example-capdefer.invalid`,
    contactId: 0,
    campaignId: 0,
    fromEmail: "noreply@example.invalid",
    renderedSubject: "test",
    renderedHtml: "<p>test</p>",
    unsubscribeUrl: "https://example.invalid/u/x",
    metadata: { test: TEST_TAG },
  };
  if (opts.deferState) payload.deferState = opts.deferState;

  const res = await pool.query<{
    id: number;
    created_at: Date;
    status: string;
    attempts: number;
    brain_payload: any;
    scheduled_send_time: Date | null;
  }>(
    `INSERT INTO send_queue (status, source, brain_payload, scheduled_send_time, created_at, attempts, campaign_id, contact_id)
     VALUES ('queued', 'brain_api', $1::jsonb, NOW(), NOW() - ($2 || ' minutes')::interval, $3, $4, $5)
     RETURNING id, created_at, status, attempts, brain_payload, scheduled_send_time`,
    [JSON.stringify(payload), String(ageMin), opts.attempts ?? 0, testCampaignId, testContactId],
  );
  const r = res.rows[0];
  createdIds.push(r.id);
  // Construct a SendQueue-shaped object matching what claimQueueItems returns
  const row: SendQueue = {
    id: r.id,
    campaignId: null,
    contactId: null,
    nodeId: null,
    sendingDomainId: null,
    status: r.status as any,
    scheduledSendTime: r.scheduled_send_time,
    sentAt: null,
    error: null,
    providerMessageId: null,
    attempts: r.attempts,
    createdAt: r.created_at,
    priority: 5,
    deliveredAt: null,
    bouncedAt: null,
    providerName: null,
    source: "brain_api",
    brainPayload: r.brain_payload,
    correlationId: null,
    processingStartedAt: null,
  } as any;
  return { id: r.id, row };
}

async function readRow(id: number) {
  const res = await pool.query<{
    status: string;
    attempts: number;
    brain_payload: any;
    scheduled_send_time: Date | null;
    error: string | null;
    created_at: Date;
  }>(
    `SELECT status, attempts, brain_payload, scheduled_send_time, error, created_at
     FROM send_queue WHERE id = $1`,
    [id],
  );
  return res.rows[0];
}

async function cleanup() {
  if (createdIds.length === 0) return;
  await pool.query(`DELETE FROM send_queue WHERE id = ANY($1::int[])`, [createdIds]);
}

function assert(cond: any, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

function withinRange(actual: number, low: number, high: number): boolean {
  return actual >= low && actual <= high;
}

async function main() {
  // Force load the worker module AFTER env is settable per-test.
  // We re-require nothing — `getCapacityDeferMode` reads env at call time.
  const mod = await import("../server/services/brain-queue-worker");
  const { handleCapacityDeferral, computeCapacityBackoffMs, getCapacityDeferMode } = mod;

  let pass = 0; let fail = 0;
  const tryTest = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      pass++;
    } catch (e) {
      console.error(`  ✗ ${name}`);
      console.error(`    ${e instanceof Error ? e.message : String(e)}`);
      fail++;
    }
  };

  await pickFkPair();
  console.log(`[test-capacity-defer] starting (test fk pair: campaign=${testCampaignId}, contact=${testContactId})`);

  // ── computeCapacityBackoffMs ──
  await tryTest("backoff(0) is 60-72s", async () => {
    const ms = computeCapacityBackoffMs(0, () => 1);
    assert(withinRange(ms, 60_000, 72_000), `got ${ms}ms`);
    const msMin = computeCapacityBackoffMs(0, () => 0);
    assert(msMin === 60_000, `min jitter expected 60000, got ${msMin}`);
  });
  await tryTest("backoff(1) is 120-144s", async () => {
    const ms = computeCapacityBackoffMs(1, () => 0.5);
    assert(withinRange(ms, 120_000, 144_000), `got ${ms}ms`);
  });
  await tryTest("backoff grows exponentially up to 30min cap", async () => {
    const m0 = computeCapacityBackoffMs(0, () => 0);
    const m1 = computeCapacityBackoffMs(1, () => 0);
    const m2 = computeCapacityBackoffMs(2, () => 0);
    const mBig = computeCapacityBackoffMs(20, () => 0);
    assert(m1 === m0 * 2, `m1 should be 2*m0; got m0=${m0} m1=${m1}`);
    assert(m2 === m0 * 4, `m2 should be 4*m0; got m0=${m0} m2=${m2}`);
    assert(mBig === 1_800_000, `cap should be 1800s=1_800_000ms, got ${mBig}`);
  });
  await tryTest("backoff strictly capped at 30min even with max jitter (architect caveat #1)", async () => {
    // Pre-fix, jitter was applied AFTER cap → max could reach 36 min.
    // Lock the 30-min ceiling so the next refactor cannot regress it.
    for (let n = 0; n <= 20; n++) {
      const ms = computeCapacityBackoffMs(n, () => 0.9999);
      assert(ms <= 1_800_000, `defer #${n} exceeded 30min cap: ${ms}ms`);
    }
  });

  // ── getCapacityDeferMode ──
  await tryTest("default mode is 'log'", async () => {
    delete process.env.CAPACITY_DEFER_MODE;
    assert(getCapacityDeferMode() === "log", `got ${getCapacityDeferMode()}`);
  });
  await tryTest("unknown mode falls back to 'log'", async () => {
    process.env.CAPACITY_DEFER_MODE = "bogus";
    assert(getCapacityDeferMode() === "log", `got ${getCapacityDeferMode()}`);
  });
  await tryTest("'enforce' is recognized", async () => {
    process.env.CAPACITY_DEFER_MODE = "enforce";
    assert(getCapacityDeferMode() === "enforce", `got ${getCapacityDeferMode()}`);
  });

  // ── mode=off: no mutation ──
  await tryTest("mode=off returns 'fallthrough', does not touch row", async () => {
    process.env.CAPACITY_DEFER_MODE = "off";
    const { id, row } = await insertTestRow();
    const before = await readRow(id);
    const log = mkLog();
    const out = await handleCapacityDeferral(row, "No sending domain available", log, null);
    assert(out === "fallthrough", `expected fallthrough, got ${out}`);
    const after = await readRow(id);
    assert(after.status === before.status, "status changed");
    assert(after.attempts === before.attempts, "attempts changed");
    assert(after.error === before.error, "error changed");
    assert(after.brain_payload?.deferState === undefined, "deferState appeared");
    assert(log.calls.length === 0, "should log nothing in off mode");
  });

  // ── mode=log: no mutation, but emits log ──
  await tryTest("mode=log returns 'fallthrough', emits capacity_defer_log_only, no DB change", async () => {
    process.env.CAPACITY_DEFER_MODE = "log";
    const { id, row } = await insertTestRow();
    const before = await readRow(id);
    const log = mkLog();
    const out = await handleCapacityDeferral(row, "All nodes at capacity", log, null);
    assert(out === "fallthrough", `expected fallthrough, got ${out}`);
    const after = await readRow(id);
    assert(after.status === before.status, "status changed in log mode");
    assert(after.attempts === before.attempts, "attempts changed in log mode");
    assert(after.brain_payload?.deferState === undefined, "deferState appeared in log mode");
    const logCall = log.calls.find(c => c.event === "capacity_defer_log_only");
    assert(logCall, "missing capacity_defer_log_only log entry");
    assert(logCall.data.mode === "log", `mode in log: ${logCall.data.mode}`);
    assert(logCall.data.deferCount === 1, `deferCount: ${logCall.data.deferCount}`);
    assert(typeof logCall.data.backoffSec === "number" && logCall.data.backoffSec >= 60, "backoffSec missing/wrong");
  });

  // ── mode=enforce, fresh row ──
  let firstDeferredId = 0;
  await tryTest("mode=enforce fresh row → status=queued, scheduled_send_time advanced, deferCount=1, attempts unchanged", async () => {
    process.env.CAPACITY_DEFER_MODE = "enforce";
    const { id, row } = await insertTestRow({ attempts: 0 });
    firstDeferredId = id;
    const t0 = Date.now();
    const log = mkLog();
    const out = await handleCapacityDeferral(row, "No sending domain available", log, null);
    assert(out === "deferred", `expected deferred, got ${out}`);
    const after = await readRow(id);
    assert(after.status === "queued", `status: ${after.status}`);
    assert(after.attempts === 0, `attempts must not increment on capacity defer; got ${after.attempts}`);
    assert(after.scheduled_send_time, "scheduled_send_time is null");
    const sst = new Date(after.scheduled_send_time!).getTime();
    assert(sst >= t0 + 59_000, `scheduled_send_time too early: ${sst - t0}ms after t0`);
    assert(sst <= t0 + 75_000, `scheduled_send_time too late: ${sst - t0}ms after t0`);
    assert(after.brain_payload?.deferState?.capacityDeferCount === 1, `deferCount: ${after.brain_payload?.deferState?.capacityDeferCount}`);
    assert(after.brain_payload?.deferState?.lastDeferReason === "No sending domain available", "lastDeferReason wrong");
    assert(typeof after.error === "string" && after.error.includes("deferred (capacity #1)"), `error: ${after.error}`);
  });

  // ── mode=enforce, second defer (carry state forward) ──
  await tryTest("mode=enforce second call → deferCount=2, backoff grows", async () => {
    process.env.CAPACITY_DEFER_MODE = "enforce";
    // Re-fetch the row state to get the updated deferState
    const r1 = await readRow(firstDeferredId);
    const row: SendQueue = {
      id: firstDeferredId,
      campaignId: null, contactId: null, nodeId: null, sendingDomainId: null,
      status: r1.status as any, scheduledSendTime: r1.scheduled_send_time,
      sentAt: null, error: r1.error, providerMessageId: null, attempts: r1.attempts,
      createdAt: r1.created_at, priority: 5, deliveredAt: null, bouncedAt: null,
      providerName: null, source: "brain_api", brainPayload: r1.brain_payload,
      correlationId: null, processingStartedAt: null,
    } as any;
    const t0 = Date.now();
    const log = mkLog();
    const out = await handleCapacityDeferral(row, "All nodes at capacity", log, null);
    assert(out === "deferred", `expected deferred, got ${out}`);
    const after = await readRow(firstDeferredId);
    assert(after.brain_payload?.deferState?.capacityDeferCount === 2, `deferCount should be 2, got ${after.brain_payload?.deferState?.capacityDeferCount}`);
    const sst = new Date(after.scheduled_send_time!).getTime();
    assert(sst >= t0 + 119_000, `2nd backoff too short: ${sst - t0}ms`);
    assert(sst <= t0 + 150_000, `2nd backoff too long: ${sst - t0}ms`);
    assert(after.attempts === 0, `attempts must STILL not increment; got ${after.attempts}`);
  });

  // ── mode=enforce, expired row ──
  await tryTest("mode=enforce row older than max age → status=failed with 'capacity_expired'", async () => {
    process.env.CAPACITY_DEFER_MODE = "enforce";
    // Override max age to 1 second to make the test deterministic.
    // The helper reads env at module-load via the const at the top of the file,
    // so we have to make the row genuinely old: insert with created_at 7h ago.
    const { id, row } = await insertTestRow({ ageMinutes: 7 * 60 });
    const log = mkLog();
    const out = await handleCapacityDeferral(row, "No sending domain available", log, null);
    assert(out === "expired", `expected expired, got ${out}`);
    const after = await readRow(id);
    assert(after.status === "failed", `status should be failed, got ${after.status}`);
    assert(typeof after.error === "string" && after.error.includes("capacity_expired"), `error should contain capacity_expired, got: ${after.error}`);
    assert(after.error!.includes("No sending domain available"), "error should include original reason");
    const expiredLog = log.calls.find(c => c.event === "capacity_defer_expired");
    assert(expiredLog, "missing capacity_defer_expired log");
  });

  // ── Regression guard: ensure the throttle handler path still imports cleanly ──
  await tryTest("handleCapacityDeferral is exported and callable", async () => {
    assert(typeof handleCapacityDeferral === "function", "not exported as function");
    assert(typeof computeCapacityBackoffMs === "function", "computeCapacityBackoffMs not exported");
    assert(typeof getCapacityDeferMode === "function", "getCapacityDeferMode not exported");
  });

  // ── Architect caveat #3: lock in the call-chain wiring so a future refactor
  // can't silently re-introduce the pre-P1 hot-loop by moving / deleting the
  // call site without also deleting the test. Static source-text guard is
  // intentional: it's cheap, deterministic, and survives mocks/refactors of
  // adjacent code that an e2e processQueueItem test wouldn't. ──
  await tryTest("throttle branch in processQueueItem calls handleCapacityDeferral BEFORE legacy retry", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const src = await fs.readFile(
      path.resolve(process.cwd(), "server/services/brain-queue-worker.ts"),
      "utf8",
    );
    // The throttle branch must (a) call handleCapacityDeferral, (b) act on
    // 'deferred' and 'expired' outcomes, (c) only THEN fall through to the
    // legacy `throttleAttempts = (item.attempts || 0) + 1` loop.
    const throttleStart = src.indexOf("if (isThrottleError(errorMsg))");
    assert(throttleStart > 0, "throttle branch removed");
    const helperCall = src.indexOf("handleCapacityDeferral(item", throttleStart);
    const legacyLoop = src.indexOf("throttleAttempts = (item.attempts", throttleStart);
    assert(helperCall > 0, "handleCapacityDeferral call removed from throttle branch");
    assert(legacyLoop > 0, "legacy throttle loop removed (kept as fallthrough until enforce soaks)");
    assert(helperCall < legacyLoop, "handleCapacityDeferral must run BEFORE legacy retry — order regressed");
    // Outcome handling must short-circuit on deferred/expired
    const deferredReturn = src.indexOf('=== "deferred"', helperCall);
    const expiredReturn = src.indexOf('=== "expired"', helperCall);
    assert(deferredReturn > 0 && deferredReturn < legacyLoop, 'missing `=== "deferred"` guard');
    assert(expiredReturn > 0 && expiredReturn < legacyLoop, 'missing `=== "expired"` guard');
  });

  console.log(`[test-capacity-defer] ${pass} passed, ${fail} failed`);
  await cleanup();
  await pool.end();
  if (fail > 0) process.exit(1);
}

main().catch(async (e) => {
  console.error("[test-capacity-defer] fatal:", e);
  try { await cleanup(); } catch {}
  try { await pool.end(); } catch {}
  process.exit(1);
});
