/**
 * Operator triage: detect Mailgun double open-tracking.
 *
 * Background (2026-05-16 open-rate audit):
 *   3-day rolling SES   open rate: 11.70%
 *   3-day rolling MG    open rate:  1.95%
 * Comparable volume, comparable audiences (Brain segment overlap >70%).
 * The 6x gap is too large to be ISP-mix. Working hypothesis:
 * Mailgun account-level open-tracking is rewriting our <img> pixel
 * with their own AND either (a) under-firing or (b) the URL is being
 * stripped by recipient ISPs that whitelist our domain but not MG's.
 *
 * This script is OPERATOR-FACING — it does NOT mutate anything. It
 * prints whether the gap is still present and reminds the operator
 * of the exact dashboard toggle to flip:
 *
 *   Mailgun dashboard → Sending → Domain settings → <domain> →
 *     "Open tracking" → OFF
 *
 * Exit codes:
 *   0  no gap (MG ≥ 5% of SES, OR fewer than 5k sends per provider)
 *   1  gap present — operator should disable Mailgun open-tracking
 *   2  cannot compute (no data, db failure)
 */
import { pool } from "../server/db";

(async () => {
  try {
    const r = await pool.query(`
      WITH win AS (
        SELECT NOW() - INTERVAL '7 days' AS since
      ),
      sends AS (
        SELECT n.provider_type AS provider,
               COUNT(*) FILTER (WHERE sq.status IN ('sent','delivered','bounced')) AS sent,
               COUNT(*) FILTER (WHERE sq.status = 'delivered') AS delivered
        FROM send_queue sq
        JOIN nodes n ON n.id = sq.node_id
        WHERE sq.sent_at > (SELECT since FROM win)
          AND n.provider_type IN ('ses','mailgun')
        GROUP BY n.provider_type
      ),
      opens AS (
        SELECT n.provider_type AS provider,
               COUNT(*) AS opens_total,
               COUNT(*) FILTER (
                 WHERE (e.meta->>'isBot') IS DISTINCT FROM 'true'
                   AND (e.meta->>'openType') IS DISTINCT FROM 'bot'
                   AND (e.meta->>'openType') IS DISTINCT FROM 'machine'
               ) AS opens_human
        FROM events e
        JOIN nodes n ON n.id = e.node_id
        WHERE e.created_at > (SELECT since FROM win)
          AND e.event_type = 'opened'
          AND n.provider_type IN ('ses','mailgun')
        GROUP BY n.provider_type
      )
      SELECT s.provider, s.sent, s.delivered,
             COALESCE(o.opens_total, 0) AS opens_total,
             COALESCE(o.opens_human, 0) AS opens_human
      FROM sends s
      LEFT JOIN opens o ON o.provider = s.provider
      ORDER BY s.provider
    `);

    const byProv: Record<string, { sent: number; delivered: number; opensTotal: number; opensHuman: number }> = {};
    for (const row of r.rows) {
      byProv[row.provider] = {
        sent: Number(row.sent),
        delivered: Number(row.delivered),
        opensTotal: Number(row.opens_total),
        opensHuman: Number(row.opens_human),
      };
    }

    console.log("=== Mailgun open-tracking sanity (7d) ===");
    for (const [p, s] of Object.entries(byProv)) {
      const denom = s.delivered || s.sent || 0;
      const totalRate = denom ? (s.opensTotal / denom) * 100 : 0;
      const humanRate = denom ? (s.opensHuman / denom) * 100 : 0;
      console.log(`  ${p.padEnd(8)} sent=${s.sent}  delivered=${s.delivered}  opens=${s.opensTotal} (human=${s.opensHuman})  rate=${totalRate.toFixed(2)}% (human=${humanRate.toFixed(2)}%)`);
    }

    const ses = byProv.ses, mg = byProv.mailgun;
    if (!ses || !mg) { console.log("\n  insufficient data — need both ses + mailgun"); await pool.end(); process.exit(2); }
    if (ses.sent < 5000 || mg.sent < 5000) { console.log("\n  insufficient volume — need ≥5k sends per provider"); await pool.end(); process.exit(0); }

    const sesRate = ses.opensTotal / (ses.delivered || ses.sent);
    const mgRate = mg.opensTotal / (mg.delivered || mg.sent);
    const ratio = sesRate > 0 ? mgRate / sesRate : 0;

    console.log(`\n  MG open rate is ${(ratio * 100).toFixed(1)}% of SES open rate.`);
    if (ratio < 0.05 || ratio >= 1) {
      console.log("\n  ⚠  Mailgun open rate <5% of SES (or wildly inflated >100%).");
      console.log("     Likely cause: double pixel — Mailgun account-level open tracking");
      console.log("     is rewriting our <img> tag. Fix:");
      console.log("       Mailgun dashboard → Sending → Domain settings →");
      console.log("       per active sending domain → Open tracking → OFF");
      console.log("     Our pixel + the webhook ingest path will then own opens cleanly.");
      console.log("     Re-run this check 24h after disabling.");
      await pool.end();
      process.exit(1);
    }

    console.log("\n  OK — MG open rate within healthy band of SES.");
    await pool.end();
    process.exit(0);
  } catch (e) {
    console.error("check-mailgun-open-tracking failed:", e);
    try { await pool.end(); } catch {}
    process.exit(2);
  }
})();
