/**
 * Regression guard: Brain-path predictive send-time scheduling (audit 2026-08-08).
 *
 * Why: PREDICTIVE_SEND_TIME only served the campaign scheduler; the Brain
 * escalation path (~70% of volume) always sent immediately, at hours that
 * production data showed convert 2-3x worse than each contact's learned
 * engagement hour. The /deliver intake now stamps scheduled_send_time from
 * the contact's genuine-engagement history — env-gated OFF by default, and
 * NEVER for `immediate` priority or escalation step-0 welcome sends.
 *
 * Locks in:
 *  1. nextOccurrenceOfLocalHour pure math (in-window, defer cap, invalid tz).
 *  2. getPredictiveScheduleForContact is a no-op when the flag is off.
 *  3. Pipeline wiring: called only when no scheduledAt, not immediate,
 *     and (hasEscalationStep || !isEscalation); failure cannot block intake.
 */
import { readFileSync } from "fs";
import {
  nextOccurrenceOfLocalHour,
  getPredictiveScheduleForContact,
  getPredictiveMaxDeferHours,
} from "../server/utils/predictive-send-time";

let failures = 0;
const check = (name: string, ok: boolean, detail?: string) => {
  if (ok) console.log(`  OK:   ${name}`);
  else { console.error(`  FAIL: ${name}${detail ? " — " + detail : ""}`); failures++; }
};

console.log("[test-brain-predictive-schedule]");

// 1. Pure math. Use UTC so localHourNow is deterministic.
const now = new Date("2026-08-08T10:15:00Z"); // 10:00 UTC hour
check("already in preferred hour → null (send now)", nextOccurrenceOfLocalHour(10, "UTC", now, 10) === null);
const in3h = nextOccurrenceOfLocalHour(13, "UTC", now, 10);
check("3h ahead → scheduled", in3h !== null);
check("3h ahead lands at top of target hour", in3h?.toISOString() === "2026-08-08T13:00:00.000Z", in3h?.toISOString());
check("beyond defer cap → null (send now)", nextOccurrenceOfLocalHour(23, "UTC", now, 10) === null);
const wrap = nextOccurrenceOfLocalHour(2, "UTC", new Date("2026-08-08T22:15:00Z"), 10);
check("wraps past midnight", wrap?.toISOString() === "2026-08-09T02:00:00.000Z", wrap?.toISOString());
check("invalid timezone → null, no throw", nextOccurrenceOfLocalHour(5, "Not/AZone", now, 10) === null);
check("invalid hour → null", nextOccurrenceOfLocalHour(24 as number, "UTC", now, 10) === null);
check("non-UTC tz respected", (() => {
  // 10:00 UTC = 06:00 in America/New_York (EDT, UTC-4). Preferred 8 local → +2h.
  const r = nextOccurrenceOfLocalHour(8, "America/New_York", now, 10);
  return r?.toISOString() === "2026-08-08T12:00:00.000Z";
})());
// Half-hour zone (architect review 2026-08-08): 10:15Z = 15:45 in Asia/Kolkata
// (UTC+5:30). Preferred 17 local must land at exactly 17:00 IST = 11:30Z.
const kolkata = nextOccurrenceOfLocalHour(17, "Asia/Kolkata", now, 10);
check("half-hour zone lands at exact local hour", kolkata?.toISOString() === "2026-08-08T11:30:00.000Z", kolkata?.toISOString());
// :45 zone: Asia/Kathmandu (UTC+5:45). 10:15Z = 16:00 local. Preferred 18 → 12:15Z.
const ktm = nextOccurrenceOfLocalHour(18, "Asia/Kathmandu", now, 10);
check(":45 zone lands at exact local hour", ktm?.toISOString() === "2026-08-08T12:15:00.000Z", ktm?.toISOString());
// DST fall-back: America/New_York 2026-11-01, clocks 2:00→1:00 EDT→EST.
// At 04:30Z (00:30 EDT), preferred 6 local: 06:00 EST = 11:00Z (not 10:00Z).
const fallBack = nextOccurrenceOfLocalHour(6, "America/New_York", new Date("2026-11-01T04:30:00Z"), 12);
check("DST fall-back corrected to true local hour",
  fallBack !== null && new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: "America/New_York" }).format(fallBack) === "06",
  fallBack?.toISOString());
// DST spring-forward: America/New_York 2026-03-08, 2:00→3:00. Preferred hour 2
// does not exist that day — must return null (send now), never a wrong hour.
const springForward = nextOccurrenceOfLocalHour(2, "America/New_York", new Date("2026-03-08T05:30:00Z"), 12);
check("DST spring-forward skipped hour → send now (null)", springForward === null, springForward?.toISOString());

// Defer-cap env parsing
const prevCap = process.env.PREDICTIVE_MAX_DEFER_HOURS;
delete process.env.PREDICTIVE_MAX_DEFER_HOURS;
check("default max defer is 10h", getPredictiveMaxDeferHours() === 10);
process.env.PREDICTIVE_MAX_DEFER_HOURS = "6";
check("defer cap env respected", getPredictiveMaxDeferHours() === 6);
process.env.PREDICTIVE_MAX_DEFER_HOURS = "48";
check("out-of-range cap falls back", getPredictiveMaxDeferHours() === 10);
if (prevCap !== undefined) process.env.PREDICTIVE_MAX_DEFER_HOURS = prevCap; else delete process.env.PREDICTIVE_MAX_DEFER_HOURS;

// 2. Flag off → hard no-op (must not touch the DB; would throw here if it did
// since this test may run without prod DB access on this code path).
const prevFlag = process.env.PREDICTIVE_SEND_TIME;
delete process.env.PREDICTIVE_SEND_TIME;
const offResult = await getPredictiveScheduleForContact(1, "UTC");
check("flag off → null (send now), no DB touch", offResult === null);
process.env.PREDICTIVE_SEND_TIME = "true";
const noTz = await getPredictiveScheduleForContact(1, null);
check("no timezone → null even with flag on", noTz === null);
if (prevFlag !== undefined) process.env.PREDICTIVE_SEND_TIME = prevFlag; else delete process.env.PREDICTIVE_SEND_TIME;

// 3. Pipeline wiring (static)
const src = readFileSync("server/api/deliver-pipeline.ts", "utf8");
check("pipeline imports getPredictiveScheduleForContact", src.includes('getPredictiveScheduleForContact } from "../utils/predictive-send-time"')
  || /import \{[^}]*getPredictiveScheduleForContact[^}]*\} from "\.\.\/utils\/predictive-send-time"/.test(src));
const blockStart = src.indexOf("9b. Predictive send-time");
const block = blockStart > -1 ? src.slice(blockStart, src.indexOf("createQueueItem", blockStart)) : "";
check("predictive block exists", block.length > 0);
// Hot-path budget (architect review 2026-08-08): must run AFTER dedupe so
// deduplicated rows pay nothing, and must reuse the resolver's timezone —
// never a second storage.getContact on the /deliver path.
check("predictive runs AFTER dedupe", src.indexOf("9. Dedupe") < src.indexOf("9b. Predictive send-time"));
check("no extra getContact — uses resolution.contactTimezone", block.includes("resolution.contactTimezone") && !block.includes("storage.getContact"));
check("only when Brain didn't pin scheduledAt", block.includes("!scheduledSendTime"));
check("immediate priority excluded", block.includes('payload.priority !== "immediate"'));
check("escalation step-0 welcome excluded", block.includes("hasEscalationStep || !isEscalation"));

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
