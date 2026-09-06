import { storage } from "../storage";
import { DEPOSITOR_SUNSET_SQL_GUARD, GENUINE_ENGAGEMENT_EVENT_SQL } from "../utils/depositor-sunset";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
let hygieneInterval: NodeJS.Timeout | null = null;
let decayInterval: NodeJS.Timeout | null = null;
let nightlySuppressionInterval: NodeJS.Timeout | null = null;

async function getLastRun(key: string): Promise<number> {
  try {
    const val = await storage.getSystemSetting(key);
    return typeof val === "number" ? val : 0;
  } catch {
    return 0;
  }
}

async function setLastRun(key: string): Promise<void> {
  try {
    await storage.setSystemSetting(key, Date.now());
  } catch (err) {
    console.warn(`[cron] Failed to persist last run for ${key}:`, err instanceof Error ? err.message : String(err));
  }
}

export async function startWeeklyCrons(): Promise<void> {
  console.log("[cron] Starting weekly hygiene and decay jobs + nightly engagement suppression");

  const now = Date.now();
  let lastHygiene = 0, lastDecay = 0, lastSuppression = 0;
  try {
    lastHygiene = await getLastRun("cron_last_hygiene");
    lastDecay = await getLastRun("cron_last_decay");
    lastSuppression = await getLastRun("cron_last_nightly_suppression");
  } catch {
    console.warn("[cron] Could not load last run timestamps (table may not exist yet)");
  }

  if (!hygieneInterval) {
    hygieneInterval = setInterval(async () => {
      try {
        await runHygieneJob();
        await setLastRun("cron_last_hygiene");
      } catch (err) {
        console.error("[cron] Hygiene job failed:", err instanceof Error ? err.message : String(err));
      }
    }, WEEK_MS);
  }
  
  if (!decayInterval) {
    decayInterval = setInterval(async () => {
      try {
        await runDecayJob();
        await setLastRun("cron_last_decay");
      } catch (err) {
        console.error("[cron] Decay job failed:", err instanceof Error ? err.message : String(err));
      }
    }, WEEK_MS);
  }

  if (!nightlySuppressionInterval) {
    nightlySuppressionInterval = setInterval(async () => {
      try {
        await runNightlyEngagementSuppression();
        await setLastRun("cron_last_nightly_suppression");
      } catch (err) {
        console.error("[cron] Nightly suppression failed:", err instanceof Error ? err.message : String(err));
      }
    }, DAY_MS);
  }

  if (now - lastHygiene > WEEK_MS) {
    setTimeout(async () => {
      try {
        await runHygieneJob();
        await setLastRun("cron_last_hygiene");
      } catch (err) {
        console.error("[cron] Startup hygiene job failed:", err instanceof Error ? err.message : String(err));
      }
    }, 60_000);
  }
  if (now - lastDecay > WEEK_MS) {
    setTimeout(async () => {
      try {
        await runDecayJob();
        await setLastRun("cron_last_decay");
      } catch (err) {
        console.error("[cron] Startup decay job failed:", err instanceof Error ? err.message : String(err));
      }
    }, 90_000);
  }
  if (now - lastSuppression > DAY_MS) {
    setTimeout(async () => {
      try {
        await runNightlyEngagementSuppression();
        await setLastRun("cron_last_nightly_suppression");
      } catch (err) {
        console.error("[cron] Startup nightly suppression failed:", err instanceof Error ? err.message : String(err));
      }
    }, 30_000);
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
  if (nightlySuppressionInterval) {
    clearInterval(nightlySuppressionInterval);
    nightlySuppressionInterval = null;
  }
  console.log("[cron] Weekly crons stopped");
}

export async function runHygieneJob(): Promise<number> {
  console.log("[cron] Running weekly hygiene job (marking 60-day inactive contacts)");
  try {
    const count = await storage.markInactiveContacts(60);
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

export async function runNightlyEngagementSuppression(): Promise<{ suppressed: number; markedInactive: number }> {
  console.log("[cron] Running nightly engagement suppression (consecutive-based sunset: 15 never-engaged, 30 since-last-open)");
  try {
    const { pool: dbPool } = await import("../db");

    const THRESHOLD_NEVER_ENGAGED = 15;
    const THRESHOLD_SINCE_LAST_OPEN = 30;

    const unengagedResult = await dbPool.query(`
      WITH contact_engagement AS (
        SELECT 
          c.id,
          c.email,
          c.deposit_count,
          c.created_at,
          (SELECT COUNT(*) FROM send_queue sq WHERE sq.contact_id = c.id AND sq.status IN ('sent','delivered')) as total_sends,
          (SELECT MAX(e.timestamp) FROM events e 
           WHERE e.contact_id = c.id 
             AND (${GENUINE_ENGAGEMENT_EVENT_SQL})
          ) as last_engaged_at
        FROM contacts c
        WHERE c.status = 'active'
          AND c.email NOT IN (SELECT email FROM suppression WHERE reason = 'engagement_sunset')
      )
      SELECT id, email, total_sends, last_engaged_at,
        CASE WHEN last_engaged_at IS NULL THEN total_sends
        ELSE (SELECT COUNT(*) FROM send_queue sq WHERE sq.contact_id = contact_engagement.id AND sq.status IN ('sent','delivered') AND sq.sent_at > contact_engagement.last_engaged_at)
        END as consecutive_sends
      FROM contact_engagement
      WHERE (
        (last_engaged_at IS NULL AND total_sends >= $1)
         OR (last_engaged_at IS NOT NULL AND (SELECT COUNT(*) FROM send_queue sq WHERE sq.contact_id = contact_engagement.id AND sq.status IN ('sent','delivered') AND sq.sent_at > contact_engagement.last_engaged_at) >= $2)
      )
      -- DAILY-MATRIX DEPOSITOR 90-DAY NON-BLOCK RULE (see server/utils/depositor-sunset.ts):
      -- depositors are only sunset-eligible after 90 consecutive days with no genuine opens.
      AND ${DEPOSITOR_SUNSET_SQL_GUARD}
      LIMIT 500
    `, [THRESHOLD_NEVER_ENGAGED, THRESHOLD_SINCE_LAST_OPEN]);

    const unengaged = unengagedResult.rows || [];
    let suppressed = 0;
    let markedInactive = 0;

    for (const contact of unengaged) {
      try {
        await storage.createSuppression({
          email: contact.email.toLowerCase(),
          reason: "engagement_sunset",
          source: "nightly-engagement-cron-consecutive",
          isGlobal: true,
        });
        suppressed++;
      } catch (e: any) {
        if (e?.code !== '23505') {
          console.warn(`[cron] Sunset suppression insert failed for ${contact.email}: ${e?.message || e}`);
        }
      }

      try {
        await dbPool.query(
          `UPDATE contacts SET status = 'inactive' WHERE id = $1 AND status = 'active'`,
          [contact.id]
        );
        markedInactive++;
      } catch (e: any) {
        console.warn(`[cron] Sunset inactive update failed for contact ${contact.id}: ${e?.message || e}`);
      }
    }

    console.log(`[cron] Engagement suppression complete: suppressed=${suppressed}, markedInactive=${markedInactive} (of ${unengaged.length} candidates)`);
    return { suppressed, markedInactive };
  } catch (error) {
    console.error("[cron] Engagement suppression job failed:", error);
    return { suppressed: 0, markedInactive: 0 };
  }
}

export function getWeeklyCronStatus(): { hygieneRunning: boolean; decayRunning: boolean; nightlySuppressionRunning: boolean } {
  return {
    hygieneRunning: hygieneInterval !== null,
    decayRunning: decayInterval !== null,
    nightlySuppressionRunning: nightlySuppressionInterval !== null,
  };
}
