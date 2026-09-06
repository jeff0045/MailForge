/**
 * Regression: recurring-campaign rollover failure raises an alert (audit W6, 2026-06-22).
 *
 * completeCampaignOrRollover wraps scheduleNextOccurrence in a try/catch and, on
 * failure, falls through to the terminal `sent` CAS — silently skipping the next
 * recurrence. Pre-fix the catch only logged; an operator had no signal that a
 * scheduled occurrence had been dropped. The catch must now ALSO raise a
 * campaign_rollover_failed alert (best-effort, never blocking the terminal CAS).
 *
 * Locks the invariants:
 *   [A] alert-system defines the campaign_rollover_failed type + a dedicated
 *       alertCampaignRolloverFailed method.
 *   [B] auto-sender imports alertSystem and calls alertCampaignRolloverFailed
 *       inside the scheduleNextOccurrence catch, wrapped so an alert failure
 *       can't break the rollover path.
 *
 * Pure unit test: no DB, source-grep only. Exit 0/1.
 */
import { readFileSync } from "fs";
import { join } from "path";

let failed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) { console.error(`  FAIL: ${msg}`); failed++; }
  else { console.log(`  ok   ${msg}`); }
}
const root = process.cwd();
const alertSrc = readFileSync(join(root, "server/services/alert-system.ts"), "utf8");
const senderSrc = readFileSync(join(root, "server/services/auto-sender.ts"), "utf8");

console.log("[A] alert-system exposes the rollover-failed alert");
assert(/["']campaign_rollover_failed["']/.test(alertSrc), "campaign_rollover_failed AlertType defined");
assert(/async\s+alertCampaignRolloverFailed\s*\(/.test(alertSrc), "alertCampaignRolloverFailed method defined");
// The default env-configured webhook must subscribe to the new alert, else a
// skipped recurrence is raised internally but never delivered to operators.
const loadIdx = alertSrc.indexOf("loadWebhooksFromEnv");
const loadBlock = alertSrc.slice(loadIdx, alertSrc.indexOf("addWebhook", loadIdx));
assert(/["']campaign_rollover_failed["']/.test(loadBlock), "default webhook enabledAlerts includes campaign_rollover_failed");

console.log("[B] auto-sender raises the alert in the rollover catch");
assert(/import\s*\{\s*alertSystem\s*\}\s*from\s*["']\.\/alert-system["']/.test(senderSrc), "auto-sender imports alertSystem");
assert(/alertSystem\.alertCampaignRolloverFailed\(/.test(senderSrc), "auto-sender calls alertCampaignRolloverFailed");

// The alert call must live inside the scheduleNextOccurrence try/catch, AFTER the
// scheduleNextOccurrence call, and be wrapped in its own try/catch so a failing
// alert never aborts the terminal CAS.
const schedIdx = senderSrc.indexOf("scheduleNextOccurrence(fresh)");
const casIdx = senderSrc.indexOf("tryTransitionCampaignStatus(campaign.id");
const alertIdx = senderSrc.indexOf("alertCampaignRolloverFailed(");
assert(schedIdx > -1 && casIdx > -1 && alertIdx > -1, "found rollover, terminal CAS, and alert call");
assert(alertIdx > schedIdx && alertIdx < casIdx, "alert is raised after rollover attempt and before the terminal CAS");
// Confirm the alert call is itself guarded (best-effort).
const around = senderSrc.slice(Math.max(0, alertIdx - 200), alertIdx + 200);
assert(/try\s*\{/.test(around) && /catch\s*\(\s*alertErr/.test(around), "alert call is wrapped in its own try/catch (best-effort, non-blocking)");

if (failed > 0) {
  console.error(`\nCAMPAIGN-ROLLOVER-FAILURE-ALERTS GUARD: ${failed} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\ncampaign-rollover-failure-alerts: all assertions passed");
