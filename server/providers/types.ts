import type { Node, SendingDomain, Contact, Campaign, Template } from "@shared/schema";

export interface EmailMessage {
  to: string;
  from: string;
  fromName?: string;
  replyTo?: string;
  subject: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface SendResult {
  success: boolean;
  messageId?: string;
  error?: string;
  provider: string;
  timestamp: Date;
}

export interface ProviderConfig {
  node: Node;
  domain?: SendingDomain;
}

export interface EmailProvider {
  name: string;
  send(message: EmailMessage, config: ProviderConfig): Promise<SendResult>;
  validateConfig(node: Node): Promise<{ valid: boolean; error?: string }>;
  getQuotaInfo?(node: Node): Promise<{ remaining: number; resetAt: Date }>;
}

export interface SendEmailParams {
  contact: Contact;
  campaign: Campaign;
  template: Template | null;
  node: Node;
  domain: SendingDomain;
  queueItemId: number;
}
