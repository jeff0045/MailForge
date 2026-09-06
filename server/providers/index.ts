import type { EmailProvider } from "./types";
import type { Node } from "@shared/schema";
import { SmtpProvider } from "./smtp";
import { SesProvider } from "./ses";
import { MailgunProvider } from "./mailgun";
import { SendGridProvider } from "./sendgrid";

const providers: Record<string, EmailProvider> = {
  smtp: new SmtpProvider(),
  http: new SmtpProvider(),
  ses: new SesProvider(),
  mailgun: new MailgunProvider(),
  sendgrid: new SendGridProvider(),
};

export function getProvider(node: Node): EmailProvider | null {
  const providerType = node.type.toLowerCase();
  return providers[providerType] || null;
}

export function getAvailableProviders(): string[] {
  return Object.keys(providers);
}

export * from "./types";
export { SmtpProvider } from "./smtp";
export { SesProvider } from "./ses";
export { MailgunProvider } from "./mailgun";
export { SendGridProvider } from "./sendgrid";
