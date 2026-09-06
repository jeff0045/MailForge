/**
 * T-21 (2026-05-09): Single source of truth for the per-domain
 * dedicated-outbound-IP wiring. Reads sending_domains rows that have a
 * postfix_transport set; both deploy scripts and the alignment validator
 * use this loader so the mapping cannot drift across files.
 *
 * Shape of an Assignment matches what the old hardcoded ASSIGNMENTS array
 * in script/deploy-t6-dedicated-ips.ts used, plus the listener port which
 * the bash deploy script needs for master.cf.
 *
 * status semantics:
 *   "active"   — outbound_ip set; the row gets a sender_transport entry,
 *                a master.cf transport block, a 127.0.0.1:<port> listener,
 *                and a Cloudflare A record flip.
 *   "deferred" — postfix_transport/listener_port/helo_hostname reserved
 *                but outbound_ip IS NULL (e.g. canada777.online before its
 *                OVH failover IP is provisioned). Skipped by deploy
 *                scripts; surfaced for ops visibility.
 */
import { db } from "../../server/db";
import { sendingDomains, type SendingDomain } from "../../shared/schema";
import { isNotNull } from "drizzle-orm";

export interface Assignment {
  domain: string;
  outboundIp: string | null;
  postfixTransport: string;
  listenerPort: number;
  helo: string;
  status: "active" | "deferred";
  // Per-row Cloudflare creds — needed by deploy-t6-dedicated-ips.ts to
  // flip the A record without an out-of-band lookup. Null when the row
  // is not Cloudflare-managed (caller decides whether to error).
  cloudflareZoneId: string | null;
  cloudflareApiToken: string | null;
  raw: SendingDomain;
}

function toAssignment(row: SendingDomain): Assignment | null {
  // We only care about rows that have at least transport+port+helo
  // reserved (active or deferred). Rows without postfix_transport are
  // VPS2-hosted or default-IP domains and don't participate in the
  // per-IP wiring.
  if (!row.postfixTransport || !row.listenerPort || !row.heloHostname) {
    return null;
  }
  return {
    domain: row.domain,
    outboundIp: row.outboundIp ?? null,
    postfixTransport: row.postfixTransport,
    listenerPort: row.listenerPort,
    helo: row.heloHostname,
    status: row.outboundIp ? "active" : "deferred",
    cloudflareZoneId: row.cloudflareZoneId ?? null,
    cloudflareApiToken: row.cloudflareApiToken ?? null,
    raw: row,
  };
}

/**
 * Returns ALL assignment rows (active + deferred), ordered by transport
 * name for deterministic output across runs. Callers that only want the
 * deployable subset filter by status === "active".
 */
export async function loadAssignments(): Promise<Assignment[]> {
  const rows = await db
    .select()
    .from(sendingDomains)
    .where(isNotNull(sendingDomains.postfixTransport));
  const out: Assignment[] = [];
  for (const r of rows) {
    const a = toAssignment(r);
    if (a) out.push(a);
  }
  // Backward-compat (T-21 → T-11 transition): if canada777.online still
  // has outbound_ip = NULL but the legacy CANADA777_ONLINE_IP env var is
  // set, treat the row as active. New rollouts should set the column.
  const legacyIp = process.env.CANADA777_ONLINE_IP?.trim();
  if (legacyIp) {
    const co = out.find((a) => a.domain === "canada777.online");
    if (co && !co.outboundIp) {
      co.outboundIp = legacyIp;
      co.status = "active";
    }
  }
  out.sort((a, b) => a.postfixTransport.localeCompare(b.postfixTransport));
  return out;
}

/**
 * Convenience: throw if a required Assignment field is missing. Used by
 * the deploy scripts where a half-populated row is a configuration bug.
 */
export function assertActive(a: Assignment): asserts a is Assignment & { outboundIp: string } {
  if (a.status !== "active" || !a.outboundIp) {
    throw new Error(
      `Assignment for ${a.domain} is deferred (no outbound_ip set). Set sending_domains.outbound_ip and re-run.`
    );
  }
}
