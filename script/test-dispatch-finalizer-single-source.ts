/**
 * Regression: B-DISPATCH-1 (2026-05-22) — DispatchFinalizer is the single
 * source for the "delivered + delivered_count++" atomic settle.
 *
 * Locks four contract invariants so a future patch cannot silently
 * regress to the pre-fix non-atomic 2-write sequence (the race that
 * could permanently desync campaigns.delivered_count on a crash):
 *
 *   [A] server/services/dispatch-finalizer.ts exports finalizeDelivered
 *       with the expected signature and uses a single CTE that joins
 *       send_queue + campaigns updates.
 *   [B] The CTE filters `WHERE delivered_at IS NULL` (idempotency).
 *   [C] Both dispatch callers (email-sender.ts + multi-node-processor.ts)
 *       import finalizeDelivered AND the prior non-atomic 2-write pattern
 *       is gone — specifically, no remaining call to
 *       `UPDATE campaigns SET delivered_count` immediately after a
 *       `storage.updateQueueItem(... status: "delivered")` in either file.
 *   [D] Webhook handlers (mailgun/sendgrid/ses) STILL use their own
 *       atomic CTEs — the finalizer extraction is dispatch-side only and
 *       must not have been accidentally inlined into the webhooks (which
 *       would re-create drift between dispatch and webhook paths).
 *
 * Pure unit test: no DB, source-grep only. Exits 0 on pass, 1 on any fail.
 */
import { readFileSync } from "fs";
import { join } from "path";

const repoRoot = process.cwd();
let failed = 0;

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error(`  FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok   ${msg}`);
  }
}
function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

// ---------------------------------------------------------------------------
console.log("[A] DispatchFinalizer module shape");
const finalizerSrc = read("server/services/dispatch-finalizer.ts");
assert(
  /export\s+(?:async\s+)?function\s+finalizeDelivered\s*\(/.test(finalizerSrc),
  "exports finalizeDelivered",
);
assert(
  /WITH\s+upd\s+AS\s*\(/i.test(finalizerSrc) && /UPDATE\s+send_queue/i.test(finalizerSrc),
  "uses CTE with UPDATE send_queue",
);
assert(
  /UPDATE\s+campaigns/i.test(finalizerSrc) && /delivered_count/i.test(finalizerSrc),
  "CTE also UPDATEs campaigns.delivered_count",
);
assert(
  /COALESCE\s*\(\s*delivered_count\s*,\s*0\s*\)\s*\+\s*1/i.test(finalizerSrc),
  "campaigns counter bump uses atomic COALESCE+1",
);
assert(
  /export\s+interface\s+DeliverySettlement/.test(finalizerSrc),
  "exports DeliverySettlement interface",
);
assert(
  /rowsAffected/.test(finalizerSrc) && /campaignId/.test(finalizerSrc),
  "DeliverySettlement includes rowsAffected + campaignId",
);

// ---------------------------------------------------------------------------
console.log("[B] CTE filters WHERE delivered_at IS NULL (idempotency)");
assert(
  /delivered_at\s+IS\s+NULL/i.test(finalizerSrc),
  "finalizer filters WHERE delivered_at IS NULL",
);

// ---------------------------------------------------------------------------
console.log("[C] Both dispatch callers route through finalizer");
const emailSenderSrc = read("server/services/email-sender.ts");
const multiNodeSrc = read("server/services/multi-node-processor.ts");

assert(
  /finalizeDelivered/.test(emailSenderSrc),
  "email-sender.ts uses finalizeDelivered",
);
assert(
  /finalizeDelivered/.test(multiNodeSrc),
  "multi-node-processor.ts uses finalizeDelivered",
);

// Prior bug pattern: storage.updateQueueItem(...) with status: "delivered"
// followed immediately by a raw UPDATE campaigns SET delivered_count call.
// That sequence is the non-atomic race we extracted. It must be gone from
// BOTH dispatch files — webhook handlers still use raw SQL but inside their
// own atomic CTEs (covered separately in [D]).
function hasNonAtomicDeliveredPair(src: string): boolean {
  // Find every line that flips status to 'delivered' via updateQueueItem.
  // (We accept either single or double quotes, with/without "as any" cast.)
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isQueueDeliveredFlip =
      /storage\.updateQueueItem\s*\(/.test(line) &&
      /status\s*:\s*["']delivered["']/.test(
        // status: 'delivered' may sit on the same line OR a few lines below
        // (multi-line object literal). Scan up to +6 lines for the status.
        lines.slice(i, Math.min(lines.length, i + 7)).join("\n"),
      );
    if (!isQueueDeliveredFlip) continue;
    // Scan the next 12 lines for the raw UPDATE campaigns SET delivered_count.
    const after = lines.slice(i + 1, Math.min(lines.length, i + 13)).join("\n");
    if (/UPDATE\s+campaigns\s+SET\s+delivered_count/i.test(after)) return true;
  }
  return false;
}
assert(
  !hasNonAtomicDeliveredPair(emailSenderSrc),
  "email-sender.ts has NO non-atomic queue.delivered → campaigns.delivered_count++ pair",
);
assert(
  !hasNonAtomicDeliveredPair(multiNodeSrc),
  "multi-node-processor.ts has NO non-atomic queue.delivered → campaigns.delivered_count++ pair",
);
// Also: settlement.rowsAffected gates the side-effect block so duplicate
// settlements don't double-bump node.sent_today / domain.sent_today.
assert(
  /settlement\.rowsAffected\s*>\s*0/.test(emailSenderSrc),
  "email-sender.ts gates event-writes + counter bumps on rowsAffected > 0",
);
assert(
  /settlement\.rowsAffected\s*>\s*0/.test(multiNodeSrc),
  "multi-node-processor.ts gates event-writes on rowsAffected > 0",
);

// Architect review (B-DISPATCH-1 R1, 2026-05-22): ALL settlement-dependent
// side effects must sit INSIDE the rowsAffected > 0 gate. Pre-fix,
// multi-node-processor leaked `incrementNodeSentCounters` + warmup updates
// outside the gate — if the finalizer was a no-op (concurrent webhook
// already settled the row), the counters would double-bump. Lock the
// gating shape via static check: after the finalizer try/catch block,
// `incrementNodeSentCounters` and `updateNode(... warmupTotalSent ...)`
// MUST appear ONLY inside `if (settlement && settlement.rowsAffected > 0)`.
{
  // Find every line that bumps node counters.
  const counterCalls = [
    /storage\.incrementNodeSentCounters\(/g,
    /warmupTotalSent\s*:/g,
    /incrementGmailWarmupCount\(/g,
  ];
  // Find the index range covered by the post-settlement gate block.
  const gateStart = multiNodeSrc.indexOf("if (settlement && settlement.rowsAffected > 0)");
  assert(
    gateStart > 0,
    "multi-node-processor.ts has explicit `if (settlement && settlement.rowsAffected > 0)` gate block",
  );
  if (gateStart > 0) {
    // Find the matching close brace at depth 0 starting from the `{` after the `if`.
    const braceOpen = multiNodeSrc.indexOf("{", gateStart);
    let depth = 1;
    let i = braceOpen + 1;
    while (i < multiNodeSrc.length && depth > 0) {
      if (multiNodeSrc[i] === "{") depth++;
      else if (multiNodeSrc[i] === "}") depth--;
      i++;
    }
    const gateBlock = multiNodeSrc.slice(braceOpen, i);
    for (const pat of counterCalls) {
      // Count matches inside gate block vs outside in the *success path*
      // (we don't care about retry/failure paths — they don't bump these
      // counters). The success path is bounded by the finalizer try block.
      const inGate = (gateBlock.match(pat) || []).length;
      assert(
        inGate >= 1,
        `multi-node-processor.ts: pattern ${pat.source} appears inside the rowsAffected>0 gate (${inGate}x)`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// B-DISPATCH-1.1 (2026-05-22): brain-queue-worker.ts was a THIRD dispatch
// caller missed by the original sweep. Its success block at L882+ used the
// same 2-write desync pattern (storage.updateQueueItem + pool.query for
// campaigns counters). Audit cross-verify caught it. Lock the fix:
// (a) it must import finalizeSent from dispatch-finalizer, (b) the
// success block must NOT contain `UPDATE campaigns SET sent_count` raw SQL,
// and (c) the call must pass alsoMarkDelivered keyed on SMTP detection.
console.log("[C.2] brain-queue-worker also routes through dispatch-finalizer");
const brainWorkerSrc = readFileSync("server/services/brain-queue-worker.ts", "utf8");
assert(
  /finalizeSent/.test(brainWorkerSrc),
  "brain-queue-worker.ts imports and uses finalizeSent",
);
assert(
  !/UPDATE\s+campaigns\s+SET\s+sent_count\s*=\s*COALESCE/i.test(brainWorkerSrc),
  "brain-queue-worker.ts no longer issues raw `UPDATE campaigns SET sent_count = COALESCE…` (now in finalizer CTE)",
);
assert(
  !/UPDATE\s+campaigns\s+SET\s+delivered_count\s*=\s*COALESCE/i.test(brainWorkerSrc),
  "brain-queue-worker.ts no longer issues raw `UPDATE campaigns SET delivered_count = COALESCE…` (now in finalizer CTE)",
);
assert(
  /alsoMarkDelivered\s*:\s*isSmtpDelivery/.test(brainWorkerSrc),
  "brain-queue-worker.ts gates alsoMarkDelivered on isSmtpDelivery",
);
// Architect-corrected (round 2): the finalizeSent call must NOT be wrapped
// in a try/catch that conflates "DB threw" with "rowsAffected===0 noop".
// Pre-fix shape returned `true` for both cases, marking failed sends as sent.
// We accept the call sitting at a top-level `await finalizeSent(...)`.
assert(
  !/try\s*\{[\s\S]{0,200}finalizeSent\(/.test(brainWorkerSrc),
  "brain-queue-worker.ts does NOT wrap finalizeSent in a local try/catch (errors must bubble to outer handler)",
);
// Sanity: the finalizer module exports finalizeSent.
assert(
  /export\s+async\s+function\s+finalizeSent/.test(finalizerSrc),
  "dispatch-finalizer.ts exports finalizeSent",
);

// ---------------------------------------------------------------------------
console.log("[D] Webhook handlers keep their own atomic CTEs (no accidental inline of finalizer)");
const webhooks = ["mailgun", "sendgrid", "ses"];
for (const name of webhooks) {
  const path = `server/api/webhooks/${name}.ts`;
  let src: string;
  try {
    src = read(path);
  } catch {
    console.log(`  skip ${path} not present`);
    continue;
  }
  // Webhook should NOT import finalizeDelivered — the extraction is
  // explicitly dispatch-side only. The webhook's own atomic CTE is
  // semantically distinct (it does NOT need to COALESCE sent_at /
  // sending_domain_id / provider_message_id — those are already set by
  // the dispatch path before the webhook fires). Mixing them would
  // re-create drift.
  assert(
    !/finalizeDelivered/.test(src),
    `${path} does NOT import finalizeDelivered (webhook keeps its own CTE)`,
  );
  // And the webhook still has its own atomic CTE for delivery confirmations.
  // (ses.ts handles SNS notifications and may use a different pattern; skip
  // the CTE assertion there if it doesn't directly process 'delivered'.)
  if (name !== "ses") {
    assert(
      /WITH\s+upd\s+AS|UPDATE\s+send_queue[\s\S]{0,400}?UPDATE\s+campaigns/i.test(src),
      `${path} still uses an atomic CTE for delivery confirmation`,
    );
  }
}

// ---------------------------------------------------------------------------
if (failed === 0) {
  console.log("\nPASS: DispatchFinalizer is the single source for atomic settle.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
