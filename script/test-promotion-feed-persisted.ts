/**
 * B-PROMO 2026-05-22 regression: Promotions Feed wiring is intact.
 *
 * Static-grep only — no DB hit. Verifies:
 *  [A] shared/schema.ts defines promotionSends table.
 *  [B] storage.ts exposes recordPromotionSend / getPromotionSends.
 *  [C] BOTH dispatch paths call recordPromotionSendAsync.
 *  [D] server/index.ts starts the retention sweeper.
 *  [E] /api/promotions and /api/promotions/:id routes are mounted.
 *  [F] UI page exists and is registered in App.tsx + sidebar.
 *  [G] Retention sweeper is configurable via PROMOTION_FEED_RETENTION_DAYS.
 *  [H] Recorder NEVER awaits — must stay fire-and-forget.
 */
import { readFileSync } from "node:fs";

function read(p: string): string {
  return readFileSync(p, "utf-8");
}

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`[FAIL] ${msg}`);
    process.exit(1);
  }
}

const schema = read("shared/schema.ts");
assert(/export const promotionSends = pgTable\("promotion_sends"/.test(schema),
  "[A] shared/schema.ts must declare promotionSends table");
assert(/export type PromotionSend\b/.test(schema) && /export type InsertPromotionSend\b/.test(schema),
  "[A] schema must export PromotionSend + InsertPromotionSend types");

const storage = read("server/storage.ts");
assert(/recordPromotionSend\(input: InsertPromotionSend\)/.test(storage),
  "[B] IStorage.recordPromotionSend missing");
assert(/getPromotionSends\(opts:/.test(storage),
  "[B] IStorage.getPromotionSends missing");
assert(/async recordPromotionSend\(/.test(storage),
  "[B] DatabaseStorage.recordPromotionSend impl missing");

const emailSender = read("server/services/email-sender.ts");
assert(/recordPromotionSendAsync\(/.test(emailSender),
  "[C] email-sender.ts must call recordPromotionSendAsync");
assert(/from "\.\/promotion-recorder"/.test(emailSender),
  "[C] email-sender.ts must import promotion-recorder");

const mnp = read("server/services/multi-node-processor.ts");
const mnpCalls = (mnp.match(/recordPromotionSendAsync\(/g) || []).length;
assert(mnpCalls >= 2,
  `[C] multi-node-processor.ts must call recordPromotionSendAsync at BOTH dispatch sites (found ${mnpCalls})`);

const indexTs = read("server/index.ts");
assert(/startPromotionSendsSweeper/.test(indexTs),
  "[D] server/index.ts must start the promotion-sends sweeper under RUN_BACKGROUND_WORKERS");

const routes = read("server/routes.ts");
assert(/app\.get\(["']\/api\/promotions["']/.test(routes),
  "[E] /api/promotions GET route missing");
assert(/app\.get\(["']\/api\/promotions\/:id["']/.test(routes),
  "[E] /api/promotions/:id GET route missing");
assert(/storage\.getPromotionSends\(/.test(routes),
  "[E] /api/promotions handler must delegate to storage.getPromotionSends");

const app = read("client/src/App.tsx");
assert(/import PromotionsPage from "@\/pages\/promotions"/.test(app),
  "[F] App.tsx must import PromotionsPage");
assert(/path="\/promotions" component=\{PromotionsPage\}/.test(app),
  "[F] App.tsx must register /promotions route");

const sidebar = read("client/src/components/app-sidebar.tsx");
assert(/Promotions Feed/.test(sidebar) && /\/promotions/.test(sidebar),
  "[F] app-sidebar.tsx must include Promotions Feed nav item");

const sweeper = read("server/services/promotion-sends-sweeper.ts");
assert(/PROMOTION_FEED_RETENTION_DAYS/.test(sweeper),
  "[G] sweeper must read PROMOTION_FEED_RETENTION_DAYS env");
assert(/DELETE FROM promotion_sends/.test(sweeper) && /sent_at <\s*NOW\(\) - /.test(sweeper),
  "[G] sweeper must DELETE rows older than retention cutoff");

const recorder = read("server/services/promotion-recorder.ts");
// recorder body MUST NOT block — the public function must not be async.
assert(/export function recordPromotionSendAsync\(/.test(recorder),
  "[H] recordPromotionSendAsync must be a sync void function (fire-and-forget)");
assert(!/export async function recordPromotionSendAsync/.test(recorder),
  "[H] recordPromotionSendAsync must NOT be async — would back-pressure the dispatcher");

console.log("[PASS] promotion-feed-persisted: schema + storage + 2x dispatch + sweeper + routes + UI + sidebar + retention env + fire-and-forget");
