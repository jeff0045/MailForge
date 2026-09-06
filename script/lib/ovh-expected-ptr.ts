/**
 * Single source of truth for the expected PTR (reverse DNS) of every OVH
 * failover IP we own. Imported by:
 *   - script/check-ptr-ovh.ts  (validator)
 *   - script/fix-ovh-ptr.ts    (writer via OVH API)
 *
 * Keep in sync with the per-IP HELO map in `replit.md` ("Per-IP HELO
 * assignments"). When an IP's HELO changes, its PTR must follow or
 * HELO/PTR strict-match at picky receivers will downscore.
 */
export const OVH_EXPECTED_PTR_BY_IP: Record<string, string> = {
  "142.44.211.13":  "mail2.play-777-now.com",
  "51.161.42.204":  "mail.american777.com",
  "51.161.42.205":  "mail.newfoundland777.com",
  "51.161.42.207":  "mail.canada777.today",
  "51.161.42.210":  "mail.michigan777.com",
  "51.79.35.182":   "mail.canada777.store",
  "51.79.35.183":   "mail.novascotia777.com",
  "51.79.35.184":   "mail.novascotia777.ca",
  "51.79.45.18":    "mail.newfoundland777.ca",
  "51.255.201.106": "mail.pennsylvania777.com",
};
