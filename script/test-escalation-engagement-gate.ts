/**
 * Regression guard: escalation no-deposit engagement gate (audit 2026-08-08).
 *
 * Why: 62% of the trailing-14d audience had never opened any email, ever, yet
 * the no-deposit ladder blasted them daily past the welcome phase — near-zero
 * real opens, all the complaint/reputation risk. The gate skips unengaged
 * contacts from ESCALATION_GATE_START_DAY (default 8) onward, env-gated with
 * the off|log|enforce rollout convention (mirrors CAPACITY_DEFER_MODE).
 *
 * Locks in:
 *  1. Pure decision table of shouldGateEscalationSend/isContactEngaged.
 *  2. Default mode is "log" (safe rollout), env parsing is strict.
 *  3. The gate is actually wired into processNoDepositLifecycle AFTER the
 *     lastOfferDay dedupe and only `continue`s under enforce.
 *  4. Welcome phase (day < start day) is never gated.
 */
import { readFileSync } from "fs";
import {
  getEngagementGateMode,
  getEngagementGateStartDay,
  isContactEngaged,
  shouldGateEscalationSend,
} from "../server/services/escalation-engine";

let failures = 0;
const check = (name: string, ok: boolean, detail?: string) => {
  if (ok) console.log(`  OK:   ${name}`);
  else { console.error(`  FAIL: ${name}${detail ? " — " + detail : ""}`); failures++; }
};

console.log("[test-escalation-engagement-gate]");

// 1. Decision table
const engaged = { lastInteractionAt: new Date(), leadScore: 0 };
const scored = { lastInteractionAt: null, leadScore: 5 };
const dead = { lastInteractionAt: null, leadScore: 0 };
const deadNullScore = { lastInteractionAt: null, leadScore: null as unknown as number };

check("engaged via lastInteractionAt", isContactEngaged(engaged));
check("engaged via positive leadScore", isContactEngaged(scored));
check("dead contact not engaged", !isContactEngaged(dead));
check("null leadScore not engaged", !isContactEngaged(deadNullScore));

check("day 7 never gated even for dead contact", !shouldGateEscalationSend(dead, 7, true, 8));
check("day 8 gated for dead contact with prior ladder send", shouldGateEscalationSend(dead, 8, true, 8));
check("day 42 gated for dead contact with prior ladder send", shouldGateEscalationSend(dead, 42, true, 8));
check("day 8 NOT gated for engaged contact", !shouldGateEscalationSend(engaged, 8, true, 8));
check("day 42 NOT gated for leadScore contact", !shouldGateEscalationSend(scored, 42, true, 8));
check("custom start day respected", !shouldGateEscalationSend(dead, 8, true, 15) && shouldGateEscalationSend(dead, 15, true, 15));
// First-chance exception (architect review 2026-08-08): never suppress a
// contact the ladder has not actually sent to before — late importers,
// tracking outages, capacity-deferred early sends all get their first email.
check("no prior ladder send → never gated, any day", !shouldGateEscalationSend(dead, 42, false, 8));

// 2. Env parsing
const prevMode = process.env.ESCALATION_ENGAGEMENT_GATE;
const prevDay = process.env.ESCALATION_GATE_START_DAY;
delete process.env.ESCALATION_ENGAGEMENT_GATE;
check("default mode is log", getEngagementGateMode() === "log");
process.env.ESCALATION_ENGAGEMENT_GATE = "enforce";
check("enforce parses", getEngagementGateMode() === "enforce");
process.env.ESCALATION_ENGAGEMENT_GATE = "OFF";
check("case-insensitive off", getEngagementGateMode() === "off");
process.env.ESCALATION_ENGAGEMENT_GATE = "garbage";
check("garbage falls back to log", getEngagementGateMode() === "log");
delete process.env.ESCALATION_GATE_START_DAY;
check("default start day is 8", getEngagementGateStartDay() === 8);
process.env.ESCALATION_GATE_START_DAY = "15";
check("start day env respected", getEngagementGateStartDay() === 15);
process.env.ESCALATION_GATE_START_DAY = "99";
check("out-of-range start day falls back to 8", getEngagementGateStartDay() === 8);
if (prevMode !== undefined) process.env.ESCALATION_ENGAGEMENT_GATE = prevMode; else delete process.env.ESCALATION_ENGAGEMENT_GATE;
if (prevDay !== undefined) process.env.ESCALATION_GATE_START_DAY = prevDay; else delete process.env.ESCALATION_GATE_START_DAY;

// 3. Wiring: static source checks
const src = readFileSync("server/services/escalation-engine.ts", "utf8");
const noDepositBody = src.slice(src.indexOf("async processNoDepositLifecycle"), src.indexOf("async handleDepositInterceptor"));
check("processNoDepositLifecycle calls shouldGateEscalationSend", noDepositBody.includes("shouldGateEscalationSend("));
check("gate checked after lastOfferDay dedupe",
  noDepositBody.indexOf("lastOfferDay === daysSinceReg") < noDepositBody.indexOf("shouldGateEscalationSend("));
check("only enforce mode skips (continue)", /gateMode === "enforce"\)\s*{\s*continue;/.test(noDepositBody));
check("gate skip counter logged", noDepositBody.includes("gateSkipped"));
check("gate placed before createEscalationEmail",
  noDepositBody.indexOf("shouldGateEscalationSend(") < noDepositBody.indexOf("createEscalationEmail"));
check("first-chance exception wired (lastOfferDay != null passed)",
  noDepositBody.includes("shouldGateEscalationSend(contact, offer.day, lifecycle.lastOfferDay != null)"));

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
