import type { Campaign, Contact } from "@shared/schema";

/**
 * Campaign-level contact eligibility before suppression and per-brand
 * unsubscribe checks. Existing campaigns remain active-only by default.
 */
export function isContactEligibleForCampaign(
  contact: Contact,
  campaign: Pick<Campaign, "includeInactiveContacts">,
): boolean {
  const statusAllowed =
    contact.status === "active" ||
    (campaign.includeInactiveContacts === true && contact.status === "inactive");

  return (
    statusAllowed &&
    contact.marketingStatus === "Active" &&
    contact.promoEligible !== false
  );
}