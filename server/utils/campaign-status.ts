export const NON_SENDABLE_CAMPAIGN_STATES = new Set<string>([
  "paused",
  "draft",
  "archived",
  "completed",
  "stopped",
  "cancelled",
]);

export function isCampaignSendable(status: string | null | undefined): boolean {
  if (!status) return true;
  return !NON_SENDABLE_CAMPAIGN_STATES.has(status);
}

export class CampaignNotSendableError extends Error {
  readonly campaignId: number | null;
  readonly campaignStatus: string;
  readonly skipReason = "campaign_not_sendable";
  constructor(campaignId: number | null, campaignStatus: string) {
    super(`Campaign ${campaignId ?? "<unknown>"} is not sendable (status='${campaignStatus}')`);
    this.name = "CampaignNotSendableError";
    this.campaignId = campaignId;
    this.campaignStatus = campaignStatus;
  }
}
