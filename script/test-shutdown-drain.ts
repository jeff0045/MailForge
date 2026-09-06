/**
 * T-9.5 #4: shutdown-drain semantics test.
 *
 * Verifies the event-writer's stopAndDrain() function:
 *   1. After init, queueing a failing event keeps it in the retry queue
 *   2. Calling stopAndDrain() flushes queue (or proves it tried) within budget
 *   3. After stop, no new drains run
 *
 * Run: npx tsx script/test-shutdown-drain.ts  (no DB required)
 */

import { initEventWriter, writeEvent, stopAndDrain, getEventWriterStats, __resetForTests } from "../server/utils/event-writer";

class FakePool {
  shouldFail = true;
  queries: Array<{ sql: string; params: any[] }> = [];
  async query(sql: string, params: any[]) {
    this.queries.push({ sql, params });
    if (this.shouldFail) {
      // Use a transient error so it goes to retry queue
      throw new Error("connection refused");
    }
    return { rows: [], rowCount: 0 };
  }
}

async function main() {
  let pass = 0, fail = 0;
  const log = (ok: boolean, name: string) => {
    if (ok) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}`); }
  };

  console.log("=== shutdown-drain ===");

  __resetForTests();
  const fake = new FakePool();
  initEventWriter(fake as any);

  // Insert 5 events that will fail the synchronous write and land in the retry queue
  for (let i = 0; i < 5; i++) {
    await writeEvent("INSERT INTO foo VALUES ($1)", [i], `t${i}`);
  }
  let stats = getEventWriterStats();
  log(stats.queueDepth === 5, `5 events queued for retry (depth=${stats.queueDepth})`);
  log(stats.enqueued === 5, `enqueued counter = 5 (got ${stats.enqueued})`);

  // Now flip the fake pool to succeed and call stopAndDrain
  fake.shouldFail = false;
  const remaining = await stopAndDrain(5000);
  stats = getEventWriterStats();
  log(remaining === 0, `stopAndDrain returned 0 remaining (got ${remaining})`);
  log(stats.inserted >= 5, `inserted counter ≥ 5 after drain (got ${stats.inserted})`);
  log(stats.stopRequested === true, `stopRequested flag set`);

  __resetForTests();

  // Second scenario: stopAndDrain with persistent failures should NOT hang
  __resetForTests();
  const fake2 = new FakePool();
  fake2.shouldFail = true;
  initEventWriter(fake2 as any);
  await writeEvent("INSERT INTO foo VALUES ($1)", [99], "fail");
  const t0 = Date.now();
  await stopAndDrain(2000);
  const elapsed = Date.now() - t0;
  log(elapsed < 2500, `stopAndDrain respects timeout (took ${elapsed}ms, budget 2000ms)`);

  __resetForTests();

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
