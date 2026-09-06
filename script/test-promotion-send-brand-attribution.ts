/**
 * Regression guard: promotion_sends.brand_id attribution (2026-07-05).
 *
 * Bug: the brain-push dispatcher records per-recipient promotion_sends off the
 * persisted brainPayload, which never carried brandId — Brain omits it, and the
 * intake had no campaign fallback. Result: promotion_sends.brand_id was NULL for
 * 100% of rows (146k+), so every brand-scoped Promotions-Feed query returned
 * nothing, and the Feedback-ID header fell back to 'default'.
 *
 * Fix: deliver-pipeline resolves brandId (payload.brandId ?? campaign.brandId)
 * at intake — where the campaign is already loaded (no extra hot-path DB call) —
 * and stamps it into the persisted brainPayload, which the dispatcher reads.
 *
 * This static guard locks BOTH halves so a future edit cannot silently drop the
 * fallback or the stamp and re-introduce the NULL brand attribution.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-promotion-send-brand-attribution]");

const pipeline = readFileSync(resolve("server/api/deliver-pipeline.ts"), "utf8");
if (!/const\s+resolvedBrandId\s*=\s*payload\.brandId\s*\?\?\s*\(?\s*campaign\.brandId/.test(pipeline)) {
  fail("deliver-pipeline no longer resolves brandId via campaign.brandId fallback");
} else ok("deliver-pipeline resolves brandId ?? campaign.brandId");

if (!/brainPayload:\s*\{[^}]*brandId:\s*resolvedBrandId/.test(pipeline)) {
  fail("deliver-pipeline no longer stamps resolvedBrandId into brainPayload");
} else ok("deliver-pipeline stamps resolvedBrandId into persisted brainPayload");

const proc = readFileSync(resolve("server/services/multi-node-processor.ts"), "utf8");
if (!/recordPromotionSendAsync\(\{[\s\S]*?brandId:\s*payload\.brandId/.test(proc)) {
  fail("multi-node-processor recordPromotionSendAsync no longer reads payload.brandId");
} else ok("multi-node-processor stamps payload.brandId into promotion send");

if (failures > 0) {
  console.error(`\n[test-promotion-send-brand-attribution] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log("\n[test-promotion-send-brand-attribution] PASS\n");
