/**
 * Regression guard for Bug A (2026-05-22).
 *
 * `send_queue.sending_domain_id` was NULL on 100% (9144/9144) of rows in
 * the 24h pre-fix window because no createQueueItem caller passes the
 * field — the domain is chosen at dispatch time inside
 * multi-node-processor.ts, but the dispatcher only wrote the column onto
 * the events row, never back onto the send_queue row. This broke:
 *   - per-domain bounce attribution
 *   - sending-domain ROI queries
 *   - warmup auto-promotion math (queries through send_queue)
 *
 * The fix wires `sendingDomainId: domain.id` into the success-path
 * updateQueueItem patch at the dispatcher. This test verifies the wiring
 * is present and that the field is co-located with the other dispatch-
 * time writes (status:"sent", sentAt, providerMessageId), so a future
 * edit cannot accidentally drop it while leaving the others intact.
 *
 * For runtime drift (i.e. the wiring is present but a different code path
 * is the actual hot dispatcher), the daily prod sanity probe
 * (script/check-prod-data-sanity.ts) catches it within 24h.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-sending-domain-id-stamped]");

// Helper: assert that `src` stamps sendingDomainId on the dispatch success
// path. Post-B-DISPATCH-1 (2026-05-22) the stamping moved from the inline
// updateQueueItem patch into the DispatchFinalizer (or onto the
// finalizeDelivered call itself). We accept BOTH shapes:
//   (a) the legacy inline `updateQueueItem({status, sendingDomainId: ...})`
//   (b) the new `finalizeDelivered({..., sendingDomainId: ...})` call OR
//       a sibling inline updateQueueItem that stamps `sendingDomainId`
//       (e.g. multi-node still flips to 'sent' inline + the finalizer
//       later flips to 'delivered' via COALESCE).
function assertSendingDomainStamped(fileLabel: string, src: string) {
  // (a) Inline updateQueueItem with sendingDomainId
  const inline = /updateQueueItem\([^)]*\{[\s\S]*?sendingDomainId\s*:\s*domain\.id[\s\S]*?\}/.test(
    src,
  );
  // (b) finalizeDelivered call with sendingDomainId
  const finalizer = /finalizeDelivered\s*\(\s*\{[\s\S]*?sendingDomainId\s*:\s*domain\.id[\s\S]*?\}/.test(
    src,
  );
  if (!inline && !finalizer) {
    fail(`${fileLabel}: no dispatch path stamps sendingDomainId: domain.id`);
    return;
  }
  ok(
    `${fileLabel}: stamps sendingDomainId via ${
      inline && finalizer
        ? "inline + finalizer (both)"
        : inline
        ? "inline updateQueueItem"
        : "finalizeDelivered COALESCE"
    }`,
  );
  // providerMessageId must also be stamped on the same success path —
  // either inline (multi-node still has its own status:'sent' inline write)
  // or via the finalizer's COALESCE on provider_message_id (email-sender).
  const hasProviderMessageId =
    /updateQueueItem\([^)]*\{[\s\S]*?providerMessageId[\s\S]*?\}/.test(src) ||
    /finalizeDelivered\s*\(\s*\{[\s\S]*?providerMessageId[\s\S]*?\}/.test(src);
  if (!hasProviderMessageId) {
    fail(`${fileLabel}: success-path missing providerMessageId — block layout has drifted`);
  } else {
    ok(`${fileLabel}: success-path co-locates providerMessageId (layout intact)`);
  }
}

// 1a. Primary high-volume dispatcher.
assertSendingDomainStamped(
  "multi-node-processor.ts",
  readFileSync(resolve("server/services/multi-node-processor.ts"), "utf8"),
);

// 1b. Legacy EmailSender path (still used by EmailSender.processQueue).
//     Without this lock the architect-flagged HIGH gap would silently
//     return Bug A on any path that bypasses MultiNodeProcessor.
assertSendingDomainStamped(
  "email-sender.ts",
  readFileSync(resolve("server/services/email-sender.ts"), "utf8"),
);

// 1c. DispatchFinalizer itself must include the sending_domain_id column
//     in its CTE — if a future refactor drops it, the COALESCE-stamp path
//     used by email-sender silently regresses Bug A. Locking this here
//     means assertions [1a]+[1b] in the new shape are meaningful.
const finalizerSrc = readFileSync(resolve("server/services/dispatch-finalizer.ts"), "utf8");
if (!/sending_domain_id\s*=\s*COALESCE/i.test(finalizerSrc)) {
  fail("dispatch-finalizer.ts CTE no longer COALESCE-stamps sending_domain_id");
} else {
  ok("dispatch-finalizer.ts CTE COALESCE-stamps sending_domain_id");
}

// 2. storage.createQueueItem must accept sendingDomainId in InsertSendQueue
//    schema (already wired, just guard against the field being removed).
const storage = readFileSync(resolve("server/storage.ts"), "utf8");
if (!/sending_domain_id/.test(storage) || !/sendingDomainId/.test(storage)) {
  fail(`storage.ts no longer references sending_domain_id / sendingDomainId`);
} else ok(`storage.ts retains sendingDomainId column wiring`);

if (failures > 0) {
  console.error(`\n[test-sending-domain-id-stamped] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log(`\n[test-sending-domain-id-stamped] PASS\n`);
