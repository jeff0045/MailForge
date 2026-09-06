/**
 * fix-ovh-ptr.ts — Set PTR (reverse DNS) records on OVH failover IPs via API.
 *
 * Why: 8 IPs in the OVH fleet have HELO/PTR mismatch (FCrDNS-only) which
 * downscores at picky receivers. Until 2026-05-13 this required manual fixes
 * at the OVH control panel; OVH does in fact expose a reverse-DNS API
 * (`POST /ip/{ip}/reverse`) so this can be automated.
 *
 * Usage:
 *   npx tsx script/fix-ovh-ptr.ts            # dry-run, lists what WOULD change
 *   npx tsx script/fix-ovh-ptr.ts --apply    # actually sets the PTRs
 *
 * Auth: Reads OVH_APP_KEY, OVH_APP_SECRET, OVH_CONSUMER_KEY, OVH_API_REGION
 * (defaults to ovh-eu) from env. Signs requests per OVH spec:
 *   X-Ovh-Signature: "$1$" + sha1(AS+"+"+CK+"+"+METHOD+"+"+QUERY+"+"+BODY+"+"+TS)
 *
 * Source of truth for the expected PTR map: keep in sync with
 * `script/check-ptr-ovh.ts:OVH_EXPECTED_PTR_BY_IP`.
 */
import { createHash } from "crypto";
import { OVH_EXPECTED_PTR_BY_IP } from "./lib/ovh-expected-ptr";

const OVH_REGIONS: Record<string, string> = {
  "ovh-eu":         "https://eu.api.ovh.com/1.0",
  "ovh-ca":         "https://ca.api.ovh.com/1.0",
  "ovh-us":         "https://api.us.ovhcloud.com/1.0",
  "kimsufi-eu":     "https://eu.api.kimsufi.com/1.0",
  "kimsufi-ca":     "https://ca.api.kimsufi.com/1.0",
  "soyoustart-eu":  "https://eu.api.soyoustart.com/1.0",
  "soyoustart-ca":  "https://ca.api.soyoustart.com/1.0",
};

const APP_KEY      = process.env.OVH_APP_KEY!;
const APP_SECRET   = process.env.OVH_APP_SECRET!;
const CONSUMER_KEY = process.env.OVH_CONSUMER_KEY!;
const REGION       = process.env.OVH_API_REGION || "ovh-eu";
const BASE = OVH_REGIONS[REGION];
if (!APP_KEY || !APP_SECRET || !CONSUMER_KEY) {
  console.error("Missing OVH_APP_KEY/OVH_APP_SECRET/OVH_CONSUMER_KEY in env");
  process.exit(1);
}
if (!BASE) {
  console.error(`Unknown OVH_API_REGION="${REGION}"`);
  process.exit(1);
}

const EXPECTED_PTR = OVH_EXPECTED_PTR_BY_IP;

let timeOffset = 0;
async function getTime(): Promise<number> {
  const r = await fetch(`${BASE}/auth/time`);
  if (!r.ok) throw new Error(`time fetch failed: ${r.status}`);
  return parseInt(await r.text(), 10);
}

async function ovh(method: string, path: string, body?: any): Promise<any> {
  const url = `${BASE}${path}`;
  const bodyStr = body !== undefined ? JSON.stringify(body) : "";
  const ts = Math.floor(Date.now() / 1000) + timeOffset;
  const toSign = `${APP_SECRET}+${CONSUMER_KEY}+${method}+${url}+${bodyStr}+${ts}`;
  const sig = "$1$" + createHash("sha1").update(toSign).digest("hex");
  const headers: Record<string, string> = {
    "X-Ovh-Application": APP_KEY,
    "X-Ovh-Consumer":    CONSUMER_KEY,
    "X-Ovh-Timestamp":   String(ts),
    "X-Ovh-Signature":   sig,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, { method, headers, body: bodyStr || undefined });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  if (!res.ok) {
    const err: any = new Error(`OVH ${method} ${path} → ${res.status}: ${text}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

async function getCurrentPtr(ip: string): Promise<string | null> {
  // GET /ip/{ipBlock}/reverse/{ip} — ipBlock for failover IPs is {ip}/32
  const block = encodeURIComponent(`${ip}/32`);
  try {
    const r = await ovh("GET", `/ip/${block}/reverse/${ip}`);
    return (r?.reverse || "").replace(/\.$/, "").toLowerCase() || null;
  } catch (e: any) {
    if (e.status === 404) return null;
    throw e;
  }
}

async function setPtr(ip: string, target: string): Promise<void> {
  const block = encodeURIComponent(`${ip}/32`);
  // OVH wants trailing dot on the reverse value (FQDN form)
  const reverseFqdn = target.endsWith(".") ? target : `${target}.`;
  const body = { ipReverse: ip, reverse: reverseFqdn };
  // Try POST first — if no record exists, this succeeds in one call without
  // ever putting the IP into a "no PTR" state.
  try {
    await ovh("POST", `/ip/${block}/reverse`, body);
    return;
  } catch (e: any) {
    // 409 Conflict / 400 "already exists" → existing record blocks insert.
    // Only then fall back to DELETE+POST. Other errors (auth/validation/5xx)
    // bubble up so we never silently leave the IP without a PTR.
    const blockedByExisting = e.status === 409 ||
      (e.status === 400 && /already|exist|conflict/i.test(JSON.stringify(e.body ?? "")));
    if (!blockedByExisting) throw e;
  }
  // Existing-record path: DELETE then POST. There IS a brief window with no
  // PTR (typically <1s); if the second POST fails, the IP is left bare and
  // we surface that as a hard error so the operator can re-run immediately.
  await ovh("DELETE", `/ip/${block}/reverse/${ip}`);
  try {
    await ovh("POST", `/ip/${block}/reverse`, body);
  } catch (e: any) {
    const repaired = await getCurrentPtr(ip).catch(() => null);
    throw new Error(
      `POST after DELETE failed (${e.message}). PTR state for ${ip} is now ` +
      `${repaired ? `"${repaired}"` : "MISSING (no PTR set)"} — re-run the script ASAP.`
    );
  }
}

async function main() {
  const apply = process.argv.includes("--apply");

  // Calibrate clock skew vs OVH (signature window is tight)
  try {
    const ovhTime = await getTime();
    timeOffset = ovhTime - Math.floor(Date.now() / 1000);
    console.log(`[clock] OVH time offset: ${timeOffset}s`);
  } catch (e: any) {
    console.warn(`[clock] could not fetch OVH time, using local: ${e.message}`);
  }

  console.log(`Mode: ${apply ? "APPLY (live PTR writes)" : "DRY-RUN"}`);
  console.log(`Region: ${REGION} (${BASE})`);
  console.log("");

  type Row = {
    ip: string;
    expected: string;
    current: string | null;
    action: "ok" | "set" | "change" | "missing" | "error";
    detail: string;
  };
  const rows: Row[] = [];

  for (const [ip, expected] of Object.entries(EXPECTED_PTR)) {
    let row: Row = { ip, expected, current: null, action: "error", detail: "" };
    try {
      const cur = await getCurrentPtr(ip);
      row.current = cur;
      if (!cur) {
        row.action = "missing"; row.detail = "no PTR set at OVH";
      } else if (cur === expected.toLowerCase()) {
        row.action = "ok"; row.detail = "matches expected";
      } else {
        row.action = "change"; row.detail = `change ${cur} → ${expected}`;
      }
    } catch (e: any) {
      row.detail = `OVH API error: ${e.message}`.slice(0, 200);
    }
    rows.push(row);
  }

  console.log("Current state:");
  console.table(rows.map(r => ({
    ip: r.ip,
    current: r.current ?? "(none)",
    expected: r.expected,
    action: r.action,
    detail: r.detail.length > 60 ? r.detail.slice(0, 57) + "..." : r.detail,
  })));

  const toFix = rows.filter(r => r.action === "change" || r.action === "missing");
  if (toFix.length === 0) {
    console.log("\n✅ All PTRs already correct. Nothing to do.");
    return;
  }
  console.log(`\n${toFix.length} IP(s) need PTR change.`);

  if (!apply) {
    console.log("DRY-RUN — pass --apply to commit.");
    return;
  }

  console.log("\nApplying changes...");
  const failures: { ip: string; expected: string; reason: string }[] = [];
  for (const r of toFix) {
    process.stdout.write(`  ${r.ip} → ${r.expected} ... `);
    try {
      await setPtr(r.ip, r.expected);
      console.log("OK");
    } catch (e: any) {
      console.log(`FAIL: ${e.message}`);
      failures.push({ ip: r.ip, expected: r.expected, reason: e.message });
    }
  }

  // Discovery errors (couldn't even read the current PTR) also count as failures
  const discoveryErrors = rows.filter(r => r.action === "error");
  for (const r of discoveryErrors) {
    failures.push({ ip: r.ip, expected: r.expected, reason: `discovery: ${r.detail}` });
  }

  console.log("\nDone. PTR changes can take a few minutes to propagate via DNS.");
  console.log("Re-verify with: ALLOW_PROD_DB_FROM_DEV=true npx tsx script/check-ptr-ovh.ts");

  if (failures.length > 0) {
    console.error(`\n❌ ${failures.length} failure(s):`);
    for (const f of failures) console.error(`  ${f.ip} → ${f.expected}: ${f.reason}`);
    process.exit(1);
  }
}

main().catch(e => { console.error("fatal:", e); process.exit(1); });
