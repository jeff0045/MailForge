/**
 * Regression test for server/utils/event-mirror.ts.
 *
 * Locks in the contract introduced 2026-05-16 that webhook bounce and
 * complaint events get mirrored into the `events` table. Before this
 * fix, `events.event_type='bounced'` had ZERO rows across rolling 3-day
 * windows while `send_queue.status='failed'` had 93,976 — so every
 * delivery-rate / open-rate denominator was wrong.
 *
 * Acceptance criteria:
 *  (a) calling mirrorBounceOrComplaint once writes exactly one row
 *      keyed on (send_queue_id, event_type)
 *  (b) calling it a second time with the same (send_queue_id, event_type)
 *      writes NO additional row (idempotent across webhook retries)
 *  (c) a different event_type on the same send_queue_id IS written
 *      (bounce + complaint can both exist for the same send)
 *  (d) sendQueueId=null + contactId=null is rejected (writes nothing)
 *
 * Uses temp send_queue rows + cleans up its own events. Safe against
 * prod data: every insert is keyed to send_queue rows the test created
 * itself, and they are deleted in the finally block.
 */
import { pool } from "../server/db";
import { initEventWriter } from "../server/utils/event-writer";
import { mirrorBounceOrComplaint } from "../server/utils/event-mirror";

async function getEventCount(sqId: number, type: "bounced" | "complained"): Promise<number> {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS c FROM events WHERE send_queue_id = $1 AND event_type = $2`,
    [sqId, type],
  );
  return Number(r.rows[0]?.c ?? 0);
}

async function flushEventWriter(maxWaitMs = 3000): Promise<void> {
  // event-writer queues transient failures; for this test we just await
  // a short window after each write so the in-memory drain catches up.
  await new Promise(r => setTimeout(r, 150));
  const _ = maxWaitMs;
}

(async () => {
  let pass = 0;
  let fail = 0;
  const failures: string[] = [];
  function check(label: string, cond: boolean, detail = "") {
    if (cond) { pass++; console.log(`PASS  ${label}`); }
    else { fail++; failures.push(`FAIL  ${label}  ${detail}`); console.error(failures[failures.length - 1]); }
  }

  // Bring up event-writer the same way server boot does.
  try { initEventWriter(pool); } catch { /* may already be initialised */ }

  // Pick a real contact + campaign + sending_domain so the FK constraints
  // (if added later) won't reject; we don't add new ones to avoid churn.
  const [{ rows: [contactRow] }, { rows: [campaignRow] }, { rows: [domainRow] }, { rows: [nodeRow] }] = await Promise.all([
    pool.query(`SELECT id FROM contacts ORDER BY id LIMIT 1`),
    pool.query(`SELECT id FROM campaigns ORDER BY id LIMIT 1`),
    pool.query(`SELECT id FROM sending_domains ORDER BY id LIMIT 1`),
    pool.query(`SELECT id FROM nodes ORDER BY id LIMIT 1`),
  ] as any);
  if (!contactRow || !campaignRow) {
    console.error("Cannot run: prod db has no contacts/campaigns to anchor the test against.");
    process.exit(2);
  }
  const contactId = Number(contactRow.id);
  const campaignId = Number(campaignRow.id);
  const sendingDomainId = domainRow ? Number(domainRow.id) : null;
  const nodeId = nodeRow ? Number(nodeRow.id) : null;

  // Create a temp send_queue row so we have a unique sendQueueId
  // The row is in status='queued' and will be cleaned up in finally.
  const sqIns = await pool.query(
    `INSERT INTO send_queue (contact_id, campaign_id, node_id, sending_domain_id, source, status, created_at)
     VALUES ($1, $2, $3, $4, 'test_bounce_mirror', 'queued', NOW())
     RETURNING id`,
    [contactId, campaignId, nodeId, sendingDomainId],
  );
  const sqId = Number(sqIns.rows[0].id);

  try {
    // (a) one write → one row
    const r1 = await mirrorBounceOrComplaint({
      eventType: "bounced",
      provider: "mailgun",
      nodeId,
      sendingDomainId,
      contactId,
      campaignId,
      sendQueueId: sqId,
      meta: { source: "test", reason: "test_hard_bounce" },
    });
    check("(a) first mirror returns true", r1 === true);
    await flushEventWriter();
    check("(a) one events row written", (await getEventCount(sqId, "bounced")) === 1);

    // (b) idempotency — second write must NOT insert
    const r2 = await mirrorBounceOrComplaint({
      eventType: "bounced",
      provider: "mailgun",
      nodeId, sendingDomainId, contactId, campaignId, sendQueueId: sqId,
      meta: { source: "test", reason: "duplicate_should_be_dropped" },
    });
    check("(b) second mirror returns false (idempotent)", r2 === false);
    await flushEventWriter();
    check("(b) still exactly one events row", (await getEventCount(sqId, "bounced")) === 1, `count=${await getEventCount(sqId, "bounced")}`);

    // (c) different event_type for same sqId → DOES write
    const r3 = await mirrorBounceOrComplaint({
      eventType: "complained",
      provider: "mailgun",
      nodeId, sendingDomainId, contactId, campaignId, sendQueueId: sqId,
      meta: { source: "test" },
    });
    check("(c) different event_type returns true", r3 === true);
    await flushEventWriter();
    check("(c) complained row written", (await getEventCount(sqId, "complained")) === 1);

    // (d) both ids null → rejected
    const r4 = await mirrorBounceOrComplaint({
      eventType: "bounced",
      provider: "mailgun",
      nodeId: null, sendingDomainId: null, contactId: null, campaignId: null, sendQueueId: null,
      meta: { source: "test" },
    });
    check("(d) null sqId+contactId rejected", r4 === false);

    // Bonus: idempotent across providers — same sqId, ses provider should still dedupe
    const r5 = await mirrorBounceOrComplaint({
      eventType: "bounced",
      provider: "ses",
      nodeId, sendingDomainId, contactId, campaignId, sendQueueId: sqId,
      meta: { source: "test_ses_dup" },
    });
    check("(bonus) cross-provider same sqId+type dedupes", r5 === false);
    check("(bonus) still exactly one bounced row", (await getEventCount(sqId, "bounced")) === 1);

    // (e) CONCURRENT-REPLAY RACE: fire N parallel mirror calls against a
    // FRESH send_queue row. With the prior implementation (SELECT pre-check
    // + INSERT) two replays could both pass the NOT EXISTS predicate and
    // both insert. With the fix (single-statement INSERT … WHERE NOT EXISTS
    // + partial unique index) exactly one row must land.
    //
    // Architect callout 2026-05-16: this test FAILS on the pre-fix code.
    const sqIns2 = await pool.query(
      `INSERT INTO send_queue (contact_id, campaign_id, node_id, sending_domain_id, source, status, created_at)
       VALUES ($1, $2, $3, $4, 'test_bounce_mirror_race', 'queued', NOW())
       RETURNING id`,
      [contactId, campaignId, nodeId, sendingDomainId],
    );
    const sqIdRace = Number(sqIns2.rows[0].id);
    try {
      const N = 12;
      const calls = Array.from({ length: N }, (_, i) => mirrorBounceOrComplaint({
        eventType: "bounced",
        provider: i % 2 === 0 ? "mailgun" : "ses",
        nodeId, sendingDomainId, contactId, campaignId, sendQueueId: sqIdRace,
        meta: { source: "test_race", attempt: i },
      }));
      const results = await Promise.all(calls);
      const trueCount = results.filter(r => r === true).length;
      const dbCount = await getEventCount(sqIdRace, "bounced");
      check(`(e) concurrent ${N}-way race → exactly one true return (got ${trueCount})`, trueCount === 1);
      check(`(e) concurrent ${N}-way race → exactly one events row (got ${dbCount})`, dbCount === 1);
    } finally {
      await pool.query(`DELETE FROM events WHERE send_queue_id = $1`, [sqIdRace]).catch(() => {});
      await pool.query(`DELETE FROM send_queue WHERE id = $1`, [sqIdRace]).catch(() => {});
    }

  } finally {
    // Clean up — events first (FK-less but tidy), then send_queue row.
    await pool.query(`DELETE FROM events WHERE send_queue_id = $1`, [sqId]).catch(() => {});
    await pool.query(`DELETE FROM send_queue WHERE id = $1`, [sqId]).catch(() => {});
    await pool.end();
  }

  console.log(`\n${pass} pass, ${fail} fail`);
  if (fail > 0) process.exit(1);
  process.exit(0);
})().catch(err => {
  console.error("Test crashed:", err);
  process.exit(2);
});
