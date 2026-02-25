import { storage } from "../storage";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
let hygieneInterval: NodeJS.Timeout | null = null;
let decayInterval: NodeJS.Timeout | null = null;

export async function startWeeklyCrons(): Promise<void> {
  console.log("[cron] Starting weekly hygiene and decay jobs");
  
  if (!hygieneInterval) {
    hygieneInterval = setInterval(async () => {
      await runHygieneJob();
    }, WEEK_MS);
  }
  
  if (!decayInterval) {
    decayInterval = setInterval(async () => {
      await runDecayJob();
    }, WEEK_MS);
  }
}

export function stopWeeklyCrons(): void {
  if (hygieneInterval) {
    clearInterval(hygieneInterval);
    hygieneInterval = null;
  }
  if (decayInterval) {
    clearInterval(decayInterval);
    decayInterval = null;
  }
  console.log("[cron] Weekly crons stopped");
}

export async function runHygieneJob(): Promise<number> {
  console.log("[cron] Running weekly hygiene job (marking 90-day inactive contacts)");
  try {
    const count = await storage.markInactiveContacts(90);
    console.log(`[cron] Hygiene complete: marked ${count} contacts as inactive`);
    return count;
  } catch (error) {
    console.error("[cron] Hygiene job failed:", error);
    return 0;
  }
}

export async function runDecayJob(): Promise<number> {
  console.log("[cron] Running weekly decay job (-1 point for inactive contacts)");
  try {
    const count = await storage.applyWeeklyDecay();
    console.log(`[cron] Decay complete: decremented score for ${count} contacts`);
    return count;
  } catch (error) {
    console.error("[cron] Decay job failed:", error);
    return 0;
  }
}

export function getWeeklyCronStatus(): { hygieneRunning: boolean; decayRunning: boolean } {
  return {
    hygieneRunning: hygieneInterval !== null,
    decayRunning: decayInterval !== null,
  };
}
