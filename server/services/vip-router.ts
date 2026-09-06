import { Contact } from "@shared/schema";

const VIP_DEPOSIT_THRESHOLD = 288;

export type ProviderPriority = "mailgun" | "ses" | "vps";

export interface VIPRoutingDecision {
  contactId: number;
  isVIP: boolean;
  totalDeposited: number;
  preferredProvider: ProviderPriority;
  useHighReputationPool: boolean;
  reason: string;
}

export function determineVIPRouting(contact: Contact): VIPRoutingDecision {
  const totalDeposited = parseFloat(contact.totalDeposited?.toString() || "0");
  const isVIP = totalDeposited >= VIP_DEPOSIT_THRESHOLD;
  const financialSegment = contact.financialSegment;

  if (isVIP || financialSegment === "VIP") {
    return {
      contactId: contact.id,
      isVIP: true,
      totalDeposited,
      preferredProvider: "mailgun",
      useHighReputationPool: true,
      reason: `VIP ($${totalDeposited.toFixed(2)} deposited) - routing through Mailgun high-reputation pool`,
    };
  }

  if (financialSegment === "BonusHunter") {
    return {
      contactId: contact.id,
      isVIP: false,
      totalDeposited,
      preferredProvider: "vps",
      useHighReputationPool: false,
      reason: `BonusHunter - blocked from promotional campaigns`,
    };
  }

  if (financialSegment === "Depositor") {
    return {
      contactId: contact.id,
      isVIP: false,
      totalDeposited,
      preferredProvider: "mailgun",
      useHighReputationPool: false,
      reason: `Depositor ($${totalDeposited.toFixed(2)}) - standard Mailgun routing`,
    };
  }

  return {
    contactId: contact.id,
    isVIP: false,
    totalDeposited,
    preferredProvider: "vps",
    useHighReputationPool: false,
    reason: `Lead - VPS warmup node rotation`,
  };
}

export function selectProviderForContact(
  contact: Contact,
  availableProviders: { mailgun: boolean; ses: boolean; vps: boolean }
): ProviderPriority {
  const routing = determineVIPRouting(contact);

  if (routing.preferredProvider === "mailgun" && availableProviders.mailgun) {
    return "mailgun";
  }

  if (routing.preferredProvider === "ses" && availableProviders.ses) {
    return "ses";
  }

  if (availableProviders.vps) {
    return "vps";
  }

  if (availableProviders.mailgun) {
    return "mailgun";
  }

  if (availableProviders.ses) {
    return "ses";
  }

  return "vps";
}

export function prioritizeContactsForSending(
  contacts: Contact[]
): Contact[] {
  return [...contacts].sort((a, b) => {
    const aDeposits = parseFloat(a.totalDeposited?.toString() || "0");
    const bDeposits = parseFloat(b.totalDeposited?.toString() || "0");

    if (a.financialSegment === "VIP" && b.financialSegment !== "VIP") return -1;
    if (b.financialSegment === "VIP" && a.financialSegment !== "VIP") return 1;

    if (a.financialSegment === "Depositor" && b.financialSegment === "Lead") return -1;
    if (b.financialSegment === "Depositor" && a.financialSegment === "Lead") return 1;

    return bDeposits - aDeposits;
  });
}
