import { sql, relations } from "drizzle-orm";
import { pgTable, text, varchar, integer, bigint, serial, timestamp, numeric, jsonb, boolean, primaryKey, unique, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// =============================================
// USERS & AUTHENTICATION
// =============================================
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: varchar("role", { length: 50 }).default("admin").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
});
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

export const apiKeys = pgTable("api_keys", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  name: varchar("name", { length: 100 }).notNull(),
  key: text("key").notNull().unique(),
  scopes: jsonb("scopes").$type<string[]>().default([]),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertApiKeySchema = createInsertSchema(apiKeys).omit({
  id: true,
  createdAt: true,
  lastUsedAt: true,
});
export type InsertApiKey = z.infer<typeof insertApiKeySchema>;
export type ApiKey = typeof apiKeys.$inferSelect;

// =============================================
// BRANDS (Multi-Tenant Architecture)
// =============================================
export const brands = pgTable("brands", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull().unique(),
  websiteUrl: text("website_url"), // Brand website URL for CTA buttons
  senderName: varchar("sender_name", { length: 255 }), // Default "From" name for this brand
  senderEmail: varchar("sender_email", { length: 255 }), // Default "From" email for this brand
  replyTo: varchar("reply_to", { length: 255 }), // Default reply-to email
  logoUrl: text("logo_url"), // For dynamic template injection
  heroImageUrl: text("hero_image_url"), // Hero banner image URL for emails
  primaryColor: varchar("primary_color", { length: 20 }), // Brand color for templates
  secondaryColor: varchar("secondary_color", { length: 20 }), // Secondary brand color
  ctaColor: varchar("cta_color", { length: 20 }), // Call-to-action button color
  footerLogoUrl: text("footer_logo_url"), // Footer logo (can differ from header)
  defaultLanguage: varchar("default_language", { length: 10 }).default("en"), // Default language for this brand
  translations: jsonb("translations").$type<Record<string, Record<string, string>>>(), // Custom translations per language
  smtpNodeId: integer("smtp_node_id"), // Optional: dedicated SMTP node for this brand
  domainId: integer("domain_id"), // Optional: dedicated sending domain for this brand
  reengagementTemplateId: integer("reengagement_template_id"), // Template for re-engagement emails
  reengagementThreshold: integer("reengagement_threshold").default(10), // Lead score threshold for re-engagement
  trackingDomain: varchar("tracking_domain", { length: 255 }), // e.g. "track.canada777.com" — per-brand tracking host (CNAME → app). Falls back to APP_BASE_URL when null.
  status: varchar("status", { length: 50 }).default("active").notNull(), // active | paused
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertBrandSchema = createInsertSchema(brands).omit({
  id: true,
  createdAt: true,
});
export type InsertBrand = z.infer<typeof insertBrandSchema>;
export type Brand = typeof brands.$inferSelect;

// =============================================
// NODES (VPS Workers + API Workers)
// =============================================
export const nodes = pgTable("nodes", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  type: varchar("type", { length: 50 }).notNull(), // smtp | http | ses | mailgun | sendgrid
  tier: integer("tier").default(3), // 1=High-trust API (SES), 2=Transactional (Mailgun/SendGrid), 3=VPS
  host: varchar("host", { length: 255 }),
  port: integer("port"),
  username: varchar("username", { length: 255 }),
  password: text("password"),
  apiKey: text("api_key"),
  dkimPrivateKey: text("dkim_private_key"), // DKIM private key for signing (2048-bit RSA)
  dkimSelector: varchar("dkim_selector", { length: 100 }), // DKIM selector (e.g., "mail", "mail2")
  // T-OVH-52: per-node DKIM rotation. While *_pending are populated, every
  // outbound mail is dual-signed (active + pending) so neither selector can
  // break delivery during the DNS propagation window. Promoted via
  // script/promote-dkim-key.ts after public TXT resolution succeeds.
  dkimSelectorPending: varchar("dkim_selector_pending", { length: 100 }),
  dkimPrivateKeyPending: text("dkim_private_key_pending"),
  dkimRotationStartedAt: timestamp("dkim_rotation_started_at"),
  maxPerHour: integer("max_per_hour").default(0),
  maxPerDay: integer("max_per_day").default(0),
  sentToday: integer("sent_today").default(0),
  sentThisHour: integer("sent_this_hour").default(0),
  warmupEnabled: boolean("warmup_enabled").default(false).notNull(), // true for VPS, false for SES/Mailgun
  warmupDay: integer("warmup_day").default(0), // Now represents "warmup step" (send-count based, not calendar)
  warmupTotalSent: integer("warmup_total_sent").default(0).notNull(), // Cumulative sends since warmup started
  warmupStartedAt: timestamp("warmup_started_at"),
  cooloffUntil: timestamp("cooloff_until"), // Persisted cooloff state for failover
  // Reputation soft-drain throttle (audit 2026-06-22). Stateless factor in [0,1]
  // recomputed each reputation check from the CURRENT score (never from the prior
  // factor) so it can NOT ratchet. 1.00 = full speed. Routing multiplies effective
  // hourly/daily caps by this. Only lowered when REPUTATION_SOFT_DRAIN_ENABLED=true.
  reputationThrottleFactor: numeric("reputation_throttle_factor", { precision: 4, scale: 2 }).default("1.00").notNull(),
  status: varchar("status", { length: 50 }).default("active").notNull(), // active | paused | offline | warmup
  lastHealthCheck: timestamp("last_health_check"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertNodeSchema = createInsertSchema(nodes).omit({
  id: true,
  createdAt: true,
  lastHealthCheck: true,
  sentToday: true,
  sentThisHour: true,
  warmupDay: true,
  warmupTotalSent: true,
  warmupStartedAt: true,
  reputationThrottleFactor: true,
});
export type InsertNode = z.infer<typeof insertNodeSchema>;
export type Node = typeof nodes.$inferSelect;

// =============================================
// SENDING DOMAINS
// =============================================
export const sendingDomains = pgTable("sending_domains", {
  id: serial("id").primaryKey(),
  domain: varchar("domain", { length: 255 }).notNull().unique(),
  nodeId: integer("node_id").references(() => nodes.id),
  dkimStatus: varchar("dkim_status", { length: 50 }).default("pending").notNull(),
  spfStatus: varchar("spf_status", { length: 50 }).default("pending").notNull(),
  dmarcStatus: varchar("dmarc_status", { length: 50 }).default("pending").notNull(),
  warmupStatus: varchar("warmup_status", { length: 50 }).default("not_started").notNull(), // not_started | warming | active | ready | paused | quarantined | burned
  warmupDay: integer("warmup_day").default(0),
  warmupStartedAt: timestamp("warmup_started_at"),
  // Audit fix #1 (2026-05-13): post-warmup cap auto-promotion. Set when a
  // domain transitions out of `warming` into `active`/`ready`. The daily
  // pipeline ramps `hard_daily_limit` 2x/day for 14 days after this date,
  // capped at 7500. Without this, domains exit warmup at their last warmup
  // limit (often 500-2300) and stay frozen there — exactly what bit
  // michigan/newjersey/pennsylvania777 (cap stuck at 500, throttled 5,203
  // sends in one 4h window). NULL on existing rows is backfilled on first
  // promotion tick to NOW() (gentle ramp from current limit).
  warmupActivatedAt: timestamp("warmup_activated_at"),
  // Audit fix #1 architect-review follow-up (2026-05-13): per-domain
  // last-promotion-tick anchor. Required because runDailyAdvancement is
  // ultimately gated by an in-memory `lastResetDate` on the
  // WarmupScheduler instance — a server restart re-initializes that to
  // today's date but does NOT remember whether today's cap promotion
  // already ran. Without this column, two restarts inside one UTC day
  // would double-bump every active domain (4x cap in a day). The
  // promoter now skips any domain whose `last_cap_promotion_at` is
  // within the last 20h.
  lastCapPromotionAt: timestamp("last_cap_promotion_at"),
  softDailyLimit: integer("soft_daily_limit").default(0),
  hardDailyLimit: integer("hard_daily_limit").default(0),
  sentToday: integer("sent_today").default(0),
  engagementScore: numeric("engagement_score", { precision: 5, scale: 2 }).default("100.00"),
  cloudflareZoneId: varchar("cloudflare_zone_id", { length: 255 }),
  cloudflareApiToken: text("cloudflare_api_token"),
  dkimSelector: varchar("dkim_selector", { length: 100 }).default("mail"),
  dkimPublicKey: text("dkim_public_key"),
  spfIncludes: text("spf_includes"),
  dmarcPolicy: varchar("dmarc_policy", { length: 20 }).default("none"),
  dmarcRua: varchar("dmarc_rua", { length: 255 }),
  // Per-IP outbound wiring (T-21, 2026-05-09): single source of truth for
  // the dedicated-outbound-IP mapping that used to be duplicated across
  // script/deploy-t6-dedicated-ips.ts (Cloudflare A records) and
  // script/deploy-ovh-sender-transport.sh (sender_transport map +
  // master.cf transport block + smtpd listener). Both deploy scripts now
  // read from these columns; adding a new dedicated-IP domain is a single
  // UPDATE + script re-run. Drift is caught by
  // script/check-ip-helo-alignment.ts.
  //   outboundIp:      dedicated OVH failover IP bound on ens3, NULL when
  //                    the domain still uses the default 142.44.211.13
  //                    (or when transport/port/helo are reserved but the
  //                    IP has not yet been provisioned at OVH — see
  //                    canada777.online).
  //   postfixTransport: the smtpXXX service name in /etc/postfix/master.cf
  //                    (matches sender_transport map RHS).
  //   listenerPort:    the localhost smtpd listener port (127.0.0.1:<port>)
  //                    that mailforge connects to; -o content_filter forces
  //                    that listener to route through postfixTransport.
  //   heloHostname:    smtp_helo_name set on the postfixTransport service;
  //                    must equal PTR(outboundIp) and be authorized by the
  //                    domain's SPF (HELO/EHLO alignment).
  outboundIp: varchar("outbound_ip", { length: 45 }),
  postfixTransport: varchar("postfix_transport", { length: 32 }),
  listenerPort: integer("listener_port"),
  heloHostname: varchar("helo_hostname", { length: 255 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertSendingDomainSchema = createInsertSchema(sendingDomains).omit({
  id: true,
  createdAt: true,
  sentToday: true,
});
export type InsertSendingDomain = z.infer<typeof insertSendingDomainSchema>;
export type SendingDomain = typeof sendingDomains.$inferSelect;

// =============================================
// IP POOLS
// =============================================
export const ipPools = pgTable("ip_pools", {
  id: serial("id").primaryKey(),
  nodeId: integer("node_id").references(() => nodes.id),
  name: varchar("name", { length: 100 }).notNull(),
  ips: jsonb("ips").$type<string[]>().default([]),
  status: varchar("status", { length: 50 }).default("active").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertIpPoolSchema = createInsertSchema(ipPools).omit({
  id: true,
  createdAt: true,
});
export type InsertIpPool = z.infer<typeof insertIpPoolSchema>;
export type IpPool = typeof ipPools.$inferSelect;

// =============================================
// POOL IPS (Individual IPs with warmup tracking)
// =============================================
export const poolIps = pgTable("pool_ips", {
  id: serial("id").primaryKey(),
  nodeId: integer("node_id").references(() => nodes.id).notNull(),
  ipAddress: varchar("ip_address", { length: 45 }).notNull(), // IPv4 or IPv6
  hostname: varchar("hostname", { length: 255 }), // e.g., mail.play-777-now.com
  weight: integer("weight").default(100).notNull(), // Traffic weight (0-100, percentage)
  warmupStatus: varchar("warmup_status", { length: 50 }).default("not_started").notNull(), // not_started | warming | ready | paused
  warmupDay: integer("warmup_day").default(0).notNull(),
  warmupStartedAt: timestamp("warmup_started_at"),
  dailyLimit: integer("daily_limit").default(50).notNull(), // Current daily limit based on warmup
  sentToday: integer("sent_today").default(0).notNull(),
  ptrStatus: varchar("ptr_status", { length: 50 }).default("unknown").notNull(), // unknown | valid | invalid | missing
  ptrRecord: varchar("ptr_record", { length: 255 }),
  lastPtrCheck: timestamp("last_ptr_check"),
  status: varchar("status", { length: 50 }).default("active").notNull(), // active | paused | disabled
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertPoolIpSchema = createInsertSchema(poolIps).omit({
  id: true,
  createdAt: true,
  sentToday: true,
  ptrRecord: true,
  lastPtrCheck: true,
});
export type InsertPoolIp = z.infer<typeof insertPoolIpSchema>;
export type PoolIp = typeof poolIps.$inferSelect;

// IP Warmup schedule (same as domain but for IPs)
export function getIpWarmupDailyLimit(day: number): number {
  const schedule: Record<number, number> = {
    1: 20, 2: 40, 3: 60, 4: 80, 5: 100,
    6: 150, 7: 200, 8: 300, 9: 400, 10: 500,
    11: 600, 12: 700, 13: 800, 14: 900, 15: 1000,
    16: 1200, 17: 1400, 18: 1600, 19: 1800, 20: 2000,
    21: 2500, 22: 3000, 23: 3500, 24: 4000, 25: 5000,
    26: 6000, 27: 7000, 28: 8000, 29: 9000, 30: 10000,
  };
  if (day <= 0) return 20;
  if (day >= 30) return 10000;
  return schedule[day] || 10000;
}

// =============================================
// ROUTING RULES
// =============================================
export const routingRules = pgTable("routing_rules", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  priority: integer("priority").default(0).notNull(), // Higher priority rules evaluated first
  isEnabled: boolean("is_enabled").default(true).notNull(),
  ruleType: varchar("rule_type", { length: 50 }).notNull(), // geo | vip | domain | provider | fallback | load_balance
  conditions: jsonb("conditions").$type<RoutingCondition[]>().default([]).notNull(),
  actions: jsonb("actions").$type<RoutingAction>().notNull(),
  matchesCount: integer("matches_count").default(0),
  lastMatchedAt: timestamp("last_matched_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Routing rule condition types
export type RoutingCondition = {
  field: "country" | "domain" | "email" | "list" | "tag" | "engagement_score" | "metadata";
  operator: "equals" | "not_equals" | "contains" | "starts_with" | "ends_with" | "greater_than" | "less_than" | "in" | "not_in";
  value: string | number | string[];
};

// Routing rule action
export type RoutingAction = {
  type: "use_node" | "use_domain" | "use_provider" | "use_pool" | "round_robin" | "weighted" | "failover";
  nodeIds?: number[];
  domainIds?: number[];
  providerTypes?: string[];
  poolIds?: number[];
  weights?: number[]; // For weighted routing
  fallbackNodeIds?: number[]; // For failover
};

export const insertRoutingRuleSchema = createInsertSchema(routingRules).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  matchesCount: true,
  lastMatchedAt: true,
});
export type InsertRoutingRule = z.infer<typeof insertRoutingRuleSchema>;
export type RoutingRule = typeof routingRules.$inferSelect;

// =============================================
// CONTACTS
// =============================================
export const contacts = pgTable("contacts", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  firstName: varchar("first_name", { length: 100 }),
  lastName: varchar("last_name", { length: 100 }),
  country: varchar("country", { length: 100 }), // Extended for full country names
  timezone: varchar("timezone", { length: 50 }), // IANA timezone (e.g., America/Toronto, Europe/Paris)
  language: varchar("language", { length: 10 }),
  brandId: integer("brand_id").references(() => brands.id), // Multi-tenant: which brand "owns" this contact
  status: varchar("status", { length: 50 }).default("active").notNull(), // active | inactive | blacklisted | unsubscribed | bounced | complained
  leadScore: integer("lead_score").default(0).notNull(), // Engagement score: +5 open, +15 click, -1/week decay
  lastInteractionAt: timestamp("last_interaction_at"), // Last open/click timestamp
  softBounceCount: integer("soft_bounce_count").default(0).notNull(), // Soft bounce tracking for hygiene
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),
  // Financial segmentation (revenue-driven targeting)
  externalUserId: varchar("external_user_id", { length: 100 }), // ID from external system (for deposit matching)
  affiliateId: varchar("affiliate_id", { length: 100 }), // Affiliate/campaign source tracking
  totalDeposited: numeric("total_deposited", { precision: 12, scale: 2 }).default("0.00"), // Sum of completed deposits
  depositCount: integer("deposit_count").default(0).notNull(), // Number of completed deposits
  totalBonuses: numeric("total_bonuses", { precision: 12, scale: 2 }).default("0.00"), // Sum of all bonuses received
  totalCashback: numeric("total_cashback", { precision: 12, scale: 2 }).default("0.00"), // Sum of all cashback received
  netGamingRevenue: numeric("net_gaming_revenue", { precision: 12, scale: 2 }).default("0.00"), // NGR = Deposits - Bonuses - Cashback
  financialSegment: varchar("financial_segment", { length: 20 }).default("Lead").notNull(), // Lead | Depositor | VIP | BonusHunter
  promoEligible: boolean("promo_eligible").default(true).notNull(), // Promotion Shield: false for BonusHunters blocked from promos
  marketingStatus: varchar("marketing_status", { length: 20 }).default("Active").notNull(), // Active | Blocked | Unsubscribed (enterprise compliance)
  ftdTriggered: boolean("ftd_triggered").default(false).notNull(), // First Time Depositor welcome email sent
  ftdTriggeredAt: timestamp("ftd_triggered_at"), // When FTD email was triggered
  // User enrichment fields (from casino backend)
  isVipSource: boolean("is_vip_source").default(false).notNull(), // VIP flag from source system
  kycStatus: varchar("kyc_status", { length: 20 }).default("unverified"), // unverified | pending | approved | rejected
  currency: varchar("currency", { length: 10 }).default("USD"), // User's preferred currency
  balance: numeric("balance", { precision: 12, scale: 2 }).default("0.00"), // Current wallet balance
  bonusBalance: numeric("bonus_balance", { precision: 12, scale: 2 }).default("0.00"), // Current bonus balance
  cashbackBalance: numeric("cashback_balance", { precision: 12, scale: 2 }).default("0.00"), // Current cashback balance
  freespins: integer("freespins").default(0), // Available free spins
  coins: integer("coins").default(0), // Loyalty coins/points
  lastLoginAt: timestamp("last_login_at"), // Last user login for activity tracking
  // Source tracking for batch management (2026 audit requirement)
  sourceFile: varchar("source_file", { length: 255 }), // Original import filename
  importBatchId: varchar("import_batch_id", { length: 100 }), // UUID for batch rollback
  importedAt: timestamp("imported_at"), // When contact was imported (vs createdAt for manual adds)
  consentGivenAt: timestamp("consent_given_at"), // When explicit marketing consent was recorded (regulatory)
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  // Hot-path indexes (audit 2026-06-22). `email` already has a UNIQUE index.
  // These accelerate brand-scoped segmentation scans and status/segment filters
  // used by the send loop and dashboard. Create CONCURRENTLY on large prod tables.
  idxContactsBrandId: index("idx_contacts_brand_id").on(t.brandId), // brand-scoped contact scans
  idxContactsBrandStatus: index("idx_contacts_brand_status").on(t.brandId, t.status), // active-contact segmentation per brand
  idxContactsFinancialSegment: index("idx_contacts_financial_segment").on(t.financialSegment), // VIP/Depositor targeting
}));

export const insertContactSchema = createInsertSchema(contacts).omit({
  id: true,
  createdAt: true,
});
export type InsertContact = z.infer<typeof insertContactSchema>;
export type Contact = typeof contacts.$inferSelect;

// =============================================
// CONTACT BRAND SUBSCRIPTIONS (Per-Brand Unsubscribe)
// =============================================
export const contactBrandSubscriptions = pgTable("contact_brand_subscriptions", {
  id: serial("id").primaryKey(),
  contactId: integer("contact_id").references(() => contacts.id).notNull(),
  brandId: integer("brand_id").references(() => brands.id).notNull(),
  status: varchar("status", { length: 20 }).default("active").notNull(), // active | unsubscribed
  unsubscribedAt: timestamp("unsubscribed_at"), // When the user unsubscribed from this brand
  unsubscribeReason: varchar("unsubscribe_reason", { length: 255 }), // Optional: reason for unsubscribe
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  uniqueContactBrand: unique().on(table.contactId, table.brandId),
}));

export const insertContactBrandSubscriptionSchema = createInsertSchema(contactBrandSubscriptions).omit({
  id: true,
  createdAt: true,
});
export type InsertContactBrandSubscription = z.infer<typeof insertContactBrandSubscriptionSchema>;
export type ContactBrandSubscription = typeof contactBrandSubscriptions.$inferSelect;

// =============================================
// CONTACT IMPORTS (Batch Tracking)
// =============================================
export const contactImports = pgTable("contact_imports", {
  id: serial("id").primaryKey(),
  batchId: varchar("batch_id", { length: 100 }).notNull().unique(), // UUID for linking to contacts
  brandId: integer("brand_id").references(() => brands.id), // Which brand the import was for
  filename: varchar("filename", { length: 255 }).notNull(),
  totalRows: integer("total_rows").default(0).notNull(),
  imported: integer("imported").default(0).notNull(), // Successfully imported count
  updated: integer("updated").default(0).notNull(), // Deduped/updated count
  failed: integer("failed").default(0).notNull(),
  blocked: integer("blocked").default(0).notNull(), // Blocked by suppression list
  status: varchar("status", { length: 50 }).default("pending").notNull(), // pending | processing | completed | failed
  errors: jsonb("errors").$type<string[]>().default([]), // Sample error messages
  createdAt: timestamp("created_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
});

export const insertContactImportSchema = createInsertSchema(contactImports).omit({
  id: true,
  createdAt: true,
  completedAt: true,
});
export type InsertContactImport = z.infer<typeof insertContactImportSchema>;
export type ContactImport = typeof contactImports.$inferSelect;

// =============================================
// PROMOTIONS (Campaign Targeting)
// =============================================
export const promotions = pgTable("promotions", {
  id: serial("id").primaryKey(),
  externalId: varchar("external_id", { length: 50 }), // ID from source system
  brandId: integer("brand_id").references(() => brands.id),
  name: varchar("name", { length: 255 }).notNull(),
  type: varchar("type", { length: 50 }).notNull(), // deposit | noDepositBonus | freespin | cashback
  promoCode: varchar("promo_code", { length: 50 }),
  title: varchar("title", { length: 255 }),
  description: text("description"),
  minDeposit: numeric("min_deposit", { precision: 12, scale: 2 }).default("0.00"),
  maxBonus: numeric("max_bonus", { precision: 12, scale: 2 }).default("0.00"),
  wagering: integer("wagering").default(35), // Wagering requirement multiplier
  percentage: integer("percentage").default(100), // Bonus percentage
  maxWithdrawal: numeric("max_withdrawal", { precision: 12, scale: 2 }).default("0.00"),
  freespins: integer("freespins").default(0),
  bonusFor: varchar("bonus_for", { length: 20 }), // 0=all, 1=1st deposit, 2=2nd, etc.
  status: varchar("status", { length: 20 }).default("active").notNull(), // active | inactive | expired
  startAt: timestamp("start_at"),
  endAt: timestamp("end_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertPromotionSchema = createInsertSchema(promotions).omit({
  id: true,
  createdAt: true,
});
export type InsertPromotion = z.infer<typeof insertPromotionSchema>;
export type Promotion = typeof promotions.$inferSelect;

// =============================================
// BONUSES (Individual Bonus Records)
// =============================================
export const bonuses = pgTable("bonuses", {
  id: serial("id").primaryKey(),
  externalId: varchar("external_id", { length: 50 }), // ID from source system
  contactId: integer("contact_id").references(() => contacts.id),
  externalUserId: varchar("external_user_id", { length: 100 }), // For matching before contact link
  promotionId: integer("promotion_id").references(() => promotions.id),
  externalPromotionId: varchar("external_promotion_id", { length: 50 }),
  depositAmount: numeric("deposit_amount", { precision: 12, scale: 2 }).default("0.00"),
  bonusAmount: numeric("bonus_amount", { precision: 12, scale: 2 }).default("0.00"),
  wagering: numeric("wagering", { precision: 12, scale: 2 }).default("0.00"), // Required wagering amount
  wagered: numeric("wagered", { precision: 12, scale: 2 }).default("0.00"), // Amount wagered so far
  claimedAmount: numeric("claimed_amount", { precision: 12, scale: 2 }).default("0.00"),
  cancelledBalance: numeric("cancelled_balance", { precision: 12, scale: 2 }).default("0.00"),
  status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | active | completed | cancelled | expired
  freespins: integer("freespins").default(0),
  usedSpins: integer("used_spins").default(0),
  maxWithdrawal: numeric("max_withdrawal", { precision: 12, scale: 2 }).default("0.00"),
  expiredAt: timestamp("expired_at"),
  claimedAt: timestamp("claimed_at"),
  completedAt: timestamp("completed_at"),
  cancelledAt: timestamp("cancelled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertBonusSchema = createInsertSchema(bonuses).omit({
  id: true,
  createdAt: true,
});
export type InsertBonus = z.infer<typeof insertBonusSchema>;
export type Bonus = typeof bonuses.$inferSelect;

// =============================================
// CASHBACKS (Individual Cashback Records)
// =============================================
export const cashbacks = pgTable("cashbacks", {
  id: serial("id").primaryKey(),
  externalId: varchar("external_id", { length: 50 }), // ID from source system
  contactId: integer("contact_id").references(() => contacts.id),
  externalUserId: varchar("external_user_id", { length: 100 }), // For matching before contact link
  amount: numeric("amount", { precision: 12, scale: 2 }).default("0.00"),
  claimAmount: numeric("claim_amount", { precision: 12, scale: 2 }).default("0.00"),
  depositRef: numeric("deposit_ref", { precision: 12, scale: 2 }).default("0.00"), // Deposit amount that triggered cashback
  status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | claimed | expired | cancelled
  wagerRequirement: numeric("wager_requirement", { precision: 12, scale: 2 }).default("0.00"),
  totalWager: numeric("total_wager", { precision: 12, scale: 2 }).default("0.00"),
  reason: varchar("reason", { length: 50 }), // Daily | Weekly | Monthly | VIP | Special
  maxWin: numeric("max_win", { precision: 12, scale: 2 }).default("0.00"),
  isClaimed: boolean("is_claimed").default(false).notNull(),
  claimedAt: timestamp("claimed_at"),
  expireAt: timestamp("expire_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertCashbackSchema = createInsertSchema(cashbacks).omit({
  id: true,
  createdAt: true,
});
export type InsertCashback = z.infer<typeof insertCashbackSchema>;
export type Cashback = typeof cashbacks.$inferSelect;

// =============================================
// WEEKLY BRAND HEALTH (Conversion Funnel Tracking)
// =============================================
export const weeklyBrandHealth = pgTable("weekly_brand_health", {
  id: serial("id").primaryKey(),
  brandId: integer("brand_id").references(() => brands.id).notNull(),
  weekStart: timestamp("week_start").notNull(), // Monday of the week
  weekEnd: timestamp("week_end").notNull(), // Sunday of the week
  newRegistrations: integer("new_registrations").default(0).notNull(),
  ftdCount: integer("ftd_count").default(0).notNull(), // First Time Depositors
  conversionRate: numeric("conversion_rate", { precision: 5, scale: 2 }).default("0.00"), // FTD/Registrations %
  totalDeposits: numeric("total_deposits", { precision: 14, scale: 2 }).default("0.00"),
  totalBonuses: numeric("total_bonuses", { precision: 14, scale: 2 }).default("0.00"),
  totalCashback: numeric("total_cashback", { precision: 14, scale: 2 }).default("0.00"),
  netProfit: numeric("net_profit", { precision: 14, scale: 2 }).default("0.00"), // NGR = Deposits - Bonuses - Cashback
  newVips: integer("new_vips").default(0),
  newBonusHunters: integer("new_bonus_hunters").default(0),
  atRiskVips: integer("at_risk_vips").default(0), // VIPs inactive > 7 days
  churnedContacts: integer("churned_contacts").default(0), // Users who unsubscribed
  emailsSent: integer("emails_sent").default(0),
  emailsOpened: integer("emails_opened").default(0),
  emailsClicked: integer("emails_clicked").default(0),
  openRate: numeric("open_rate", { precision: 5, scale: 2 }).default("0.00"),
  clickRate: numeric("click_rate", { precision: 5, scale: 2 }).default("0.00"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  brandWeekUnique: unique().on(table.brandId, table.weekStart),
}));

export const insertWeeklyBrandHealthSchema = createInsertSchema(weeklyBrandHealth).omit({
  id: true,
  createdAt: true,
});
export type InsertWeeklyBrandHealth = z.infer<typeof insertWeeklyBrandHealthSchema>;
export type WeeklyBrandHealth = typeof weeklyBrandHealth.$inferSelect;

// =============================================
// VIP RETENTION ALERTS (Automated Loyalty Checks)
// =============================================
export const vipRetentionAlerts = pgTable("vip_retention_alerts", {
  id: serial("id").primaryKey(),
  contactId: integer("contact_id").references(() => contacts.id).notNull(),
  brandId: integer("brand_id").references(() => brands.id),
  alertType: varchar("alert_type", { length: 50 }).notNull(), // large_bonus | large_cashback | inactivity | churn_risk
  triggerAmount: numeric("trigger_amount", { precision: 12, scale: 2 }),
  triggerReason: text("trigger_reason"),
  status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | email_sent | resolved | ignored
  emailSentAt: timestamp("email_sent_at"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertVipRetentionAlertSchema = createInsertSchema(vipRetentionAlerts).omit({
  id: true,
  createdAt: true,
  emailSentAt: true,
  resolvedAt: true,
});
export type InsertVipRetentionAlert = z.infer<typeof insertVipRetentionAlertSchema>;
export type VipRetentionAlert = typeof vipRetentionAlerts.$inferSelect;

// =============================================
// FTD GOLDEN HOUR SEQUENCES (7-Day Welcome Automation)
// =============================================
export const ftdGoldenHourSequences = pgTable("ftd_golden_hour_sequences", {
  id: serial("id").primaryKey(),
  contactId: integer("contact_id").references(() => contacts.id).notNull(),
  brandId: integer("brand_id").references(() => brands.id),
  ftdDate: timestamp("ftd_date").notNull(),
  sequenceDay: integer("sequence_day").default(1).notNull(), // Day 1-7
  currentStep: varchar("current_step", { length: 50 }).default("welcome").notNull(), // welcome | day2_tips | day3_offer | etc
  status: varchar("status", { length: 20 }).default("active").notNull(), // active | completed | paused | cancelled
  lastEmailSentAt: timestamp("last_email_sent_at"),
  nextEmailScheduledAt: timestamp("next_email_scheduled_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertFtdGoldenHourSequenceSchema = createInsertSchema(ftdGoldenHourSequences).omit({
  id: true,
  createdAt: true,
  lastEmailSentAt: true,
  completedAt: true,
});
export type InsertFtdGoldenHourSequence = z.infer<typeof insertFtdGoldenHourSequenceSchema>;
export type FtdGoldenHourSequence = typeof ftdGoldenHourSequences.$inferSelect;

// =============================================
// ESCALATION LIFECYCLE ENGINE (Enterprise-Grade)
// =============================================

// Escalation offer mapping by lifecycle day
export type EscalationOffer = {
  day: number;
  offer: string;
  promoCode?: string;
  phase: "welcome" | "persistence" | "hook" | "high_stakes" | "fomo" | "last_resort" | "retention";
};

// Lifecycle types
export type LifecycleType = "no_deposit" | "ftd" | "second_deposit" | "reactivation";

export const escalationLifecycles = pgTable("escalation_lifecycles", {
  id: serial("id").primaryKey(),
  contactId: integer("contact_id").references(() => contacts.id).notNull(),
  brandId: integer("brand_id").references(() => brands.id),
  lifecycleType: varchar("lifecycle_type", { length: 50 }).default("no_deposit").notNull(), // no_deposit | ftd | second_deposit | reactivation
  currentDay: integer("current_day").default(1).notNull(), // Day in lifecycle (1-42 for no_deposit, 1-7 for ftd)
  startedAt: timestamp("started_at").defaultNow().notNull(), // When lifecycle started
  lastOffer: varchar("last_offer", { length: 100 }), // Last offer sent (e.g., "200% + 100FS")
  lastOfferDay: integer("last_offer_day"), // Day when last offer was sent
  lastEmailSentAt: timestamp("last_email_sent_at"),
  nextScheduledAt: timestamp("next_scheduled_at"), // Next email scheduled
  status: varchar("status", { length: 20 }).default("active").notNull(), // active | completed | converted | cancelled | paused
  convertedAt: timestamp("converted_at"), // When they deposited (for no_deposit) or made 2nd deposit (for ftd)
  completedAt: timestamp("completed_at"), // When lifecycle ended naturally (Day 42)
  cancelReason: varchar("cancel_reason", { length: 100 }), // blocked | unsubscribed | affiliate_limit | manual
  affiliateLimitApplied: boolean("affiliate_limit_applied").default(false).notNull(), // For high-risk affiliates, limit to Day 14
  totalEmailsSent: integer("total_emails_sent").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  // Audit W3: enforce at most ONE active lifecycle per (contact, type). The
  // engine's get-then-create pattern (and concurrent ticks / boot+interval
  // double-runs) could otherwise enroll a contact twice → duplicate escalation
  // emails. createEscalationLifecycle relies on this partial unique index for
  // ON CONFLICT DO NOTHING idempotency. NOTE: on prod, DEDUPE existing active
  // duplicates first, then CREATE UNIQUE INDEX CONCURRENTLY (a plain db:push
  // will fail if duplicates already exist). See docs/operations.md.
  uqActiveLifecyclePerContactType: uniqueIndex("uq_escalation_active_contact_type")
    .on(t.contactId, t.lifecycleType)
    .where(sql`status = 'active'`),
}));

export const insertEscalationLifecycleSchema = createInsertSchema(escalationLifecycles).omit({
  id: true,
  createdAt: true,
  lastEmailSentAt: true,
  convertedAt: true,
  completedAt: true,
});
export type InsertEscalationLifecycle = z.infer<typeof insertEscalationLifecycleSchema>;
export type EscalationLifecycle = typeof escalationLifecycles.$inferSelect;

// Track individual escalation emails for analytics
export const escalationEmails = pgTable("escalation_emails", {
  id: serial("id").primaryKey(),
  lifecycleId: integer("lifecycle_id").references(() => escalationLifecycles.id).notNull(),
  contactId: integer("contact_id").references(() => contacts.id).notNull(),
  brandId: integer("brand_id").references(() => brands.id),
  lifecycleDay: integer("lifecycle_day").notNull(), // Day 1, 8, 14, etc.
  offer: varchar("offer", { length: 100 }).notNull(), // "200% + 100FS"
  promoCode: varchar("promo_code", { length: 50 }), // "BONUS1", "2ST100"
  phase: varchar("phase", { length: 30 }).notNull(), // welcome, persistence, hook, high_stakes, fomo, last_resort
  emailId: integer("email_id"), // Link to email_logs if sent
  status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | sent | opened | clicked | converted | failed
  sentAt: timestamp("sent_at"),
  openedAt: timestamp("opened_at"),
  clickedAt: timestamp("clicked_at"),
  convertedAt: timestamp("converted_at"), // When they deposited after this email
  depositAmount: numeric("deposit_amount", { precision: 12, scale: 2 }), // Amount of deposit if converted
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertEscalationEmailSchema = createInsertSchema(escalationEmails).omit({
  id: true,
  createdAt: true,
  sentAt: true,
  openedAt: true,
  clickedAt: true,
  convertedAt: true,
});
export type InsertEscalationEmail = z.infer<typeof insertEscalationEmailSchema>;
export type EscalationEmail = typeof escalationEmails.$inferSelect;

// =============================================
// CONTACT LIFECYCLE EVENTS (Golden Path Tracking)
// =============================================

export const contactLifecycleEvents = pgTable("contact_lifecycle_events", {
  id: serial("id").primaryKey(),
  contactId: integer("contact_id").references(() => contacts.id).notNull(),
  brandId: integer("brand_id").references(() => brands.id),
  eventType: varchar("event_type", { length: 50 }).notNull(), // registration | ftd | second_deposit | third_deposit | vip_upgrade | bonus_hunter_flagged | churn_risk
  milestone: varchar("milestone", { length: 50 }), // golden_path_step (1=Reg, 2=FTD, 3=2nd, 4=3rd, 5=VIP)
  previousSegment: varchar("previous_segment", { length: 50 }),
  newSegment: varchar("new_segment", { length: 50 }),
  transactionAmount: numeric("transaction_amount", { precision: 12, scale: 2 }),
  metadata: jsonb("metadata").default({}).notNull(),
  triggeredBy: varchar("triggered_by", { length: 100 }), // system | import | webhook | manual
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertContactLifecycleEventSchema = createInsertSchema(contactLifecycleEvents).omit({
  id: true,
  createdAt: true,
});
export type InsertContactLifecycleEvent = z.infer<typeof insertContactLifecycleEventSchema>;
export type ContactLifecycleEvent = typeof contactLifecycleEvents.$inferSelect;

// =============================================
// LISTS & LIST CONTACTS
// =============================================
export const lists = pgTable("lists", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  contactCount: integer("contact_count").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertListSchema = createInsertSchema(lists).omit({
  id: true,
  createdAt: true,
  contactCount: true,
});
export type InsertList = z.infer<typeof insertListSchema>;
export type List = typeof lists.$inferSelect;

export const listContacts = pgTable("list_contacts", {
  listId: integer("list_id").notNull().references(() => lists.id, { onDelete: "cascade" }),
  contactId: integer("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
  addedAt: timestamp("added_at").defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.listId, table.contactId] }),
}));

export const insertListContactSchema = createInsertSchema(listContacts).omit({
  addedAt: true,
});
export type InsertListContact = z.infer<typeof insertListContactSchema>;
export type ListContact = typeof listContacts.$inferSelect;

// =============================================
// SEGMENTS - Enterprise Dynamic Segment Controller
// =============================================

// Segment rule types for dynamic evaluation
export type SegmentRuleOperator = 
  | "equals" | "not_equals" | "eq" | "ne" | "neq"
  | "greater_than" | "less_than" | "greater_than_or_equals" | "less_than_or_equals"
  | "gt" | "lt" | "gte" | "lte"
  | "contains" | "not_contains" | "starts_with" | "ends_with"
  | "is_null" | "is_not_null"
  | "in_list" | "not_in_list"
  | "days_ago_greater" | "days_ago_less";

export type SegmentRule = {
  field: string;
  operator: SegmentRuleOperator;
  value: string | number | boolean | string[] | null;
};

export type SegmentDefinition = {
  rules: SegmentRule[];
  logic: "AND" | "OR";
  isDynamic: boolean; // true = evaluate at send-time, false = static list
};

export const segments = pgTable("segments", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  definitionJson: jsonb("definition_json").$type<SegmentDefinition>().default({ rules: [], logic: "AND", isDynamic: true }),
  estimatedCount: integer("estimated_count").default(0),
  brandId: integer("brand_id").references(() => brands.id),
  isSystemSegment: boolean("is_system_segment").default(false), // Pre-built enterprise segments
  lastEvaluatedAt: timestamp("last_evaluated_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertSegmentSchema = createInsertSchema(segments).omit({
  id: true,
  createdAt: true,
  estimatedCount: true,
});
export type InsertSegment = z.infer<typeof insertSegmentSchema>;
export type Segment = typeof segments.$inferSelect;

export const segmentContacts = pgTable("segment_contacts", {
  segmentId: integer("segment_id").notNull().references(() => segments.id, { onDelete: "cascade" }),
  contactId: integer("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
  addedAt: timestamp("added_at").defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.segmentId, table.contactId] }),
}));

export const insertSegmentContactSchema = createInsertSchema(segmentContacts).omit({
  addedAt: true,
});
export type InsertSegmentContact = z.infer<typeof insertSegmentContactSchema>;
export type SegmentContact = typeof segmentContacts.$inferSelect;

// =============================================
// TEMPLATES
// =============================================
// Template metadata type (stored in templates.metadata)
export type TemplateMetadata = {
  main_image_url?: string; // Default hero image URL from ZIP import (global fallback)
  brand_hero_images?: Record<string, string>; // Per-brand hero images: { "Canada777": "url1", "Europa777": "url2" }
  source_zip?: string; // Original ZIP filename
  imported_at?: string; // ISO timestamp of import
  studio_version?: string; // Email studio version that created the template
};

export const templates = pgTable("templates", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  brand: varchar("brand", { length: 100 }), // Legacy text brand name
  brandId: integer("brand_id").references(() => brands.id), // Multi-tenant: link template to brand
  language: varchar("language", { length: 10 }).default("en"),
  subject: varchar("subject", { length: 255 }),
  html: text("html"),
  plainText: text("plain_text"),
  variables: jsonb("variables").$type<string[]>().default([]),
  translations: jsonb("translations").$type<Record<string, Record<string, string>>>(), // Multi-language translations from ZIP import
  metadata: jsonb("metadata").$type<TemplateMetadata>().default({}), // ZIP import metadata (main_image_url, etc.)
  version: integer("version").default(1),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertTemplateSchema = createInsertSchema(templates).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  version: true,
});
export type InsertTemplate = z.infer<typeof insertTemplateSchema>;
export type Template = typeof templates.$inferSelect;

// =============================================
// CAMPAIGNS
// =============================================
export type NodeRoutingConfig = {
  nodeId: number;
  isActive: boolean;
  weight: number;
  hourlyLimit: number;
  sentThisHour?: number;
};

export const campaigns = pgTable("campaigns", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  brandId: integer("brand_id").references(() => brands.id), // Multi-tenant: which brand owns this campaign
  subject: varchar("subject", { length: 255 }),
  fromName: varchar("from_name", { length: 255 }),
  fromEmail: varchar("from_email", { length: 255 }),
  replyTo: varchar("reply_to", { length: 255 }),
  templateId: integer("template_id").references(() => templates.id),
  segmentId: integer("segment_id").references(() => segments.id),
  listId: integer("list_id").references(() => lists.id),
  listIds: jsonb("list_ids").$type<number[]>().default([]), // Multiple lists for combined targeting
  segmentIds: jsonb("segment_ids").$type<number[]>().default([]), // Multiple segments for combined targeting
  includeInactiveContacts: boolean("include_inactive_contacts").default(false).notNull(), // Include inactive (not blocked/invalid) contacts in targeting
  nodeIds: jsonb("node_ids").$type<number[]>().default([]), // Multiple nodes for rotation
  nodeConfig: jsonb("node_config").$type<NodeRoutingConfig[]>().default([]), // Smart routing config per node
  routingStrategy: varchar("routing_strategy", { length: 50 }).default("round_robin"), // round_robin | weighted
  domainId: integer("domain_id").references(() => sendingDomains.id), // Primary sending domain
  domainIds: jsonb("domain_ids").$type<number[]>().default([]), // Multiple domains for rotation (50+ recommended at scale)
  providerWeights: jsonb("provider_weights").$type<{ ses: number; mailgun: number; sendgrid: number; smtp: number }>(), // Provider diversity: e.g., {ses: 70, mailgun: 20, smtp: 10}
  status: varchar("status", { length: 50 }).default("draft").notNull(), // draft | scheduled | sending | sent | paused | cancelled
  campaignType: varchar("campaign_type", { length: 50 }).default("transactional"), // transactional | promotional - for Promotion Shield filtering
  statusReason: text("status_reason"), // Reason for pause (engagement, manual, etc.)
  statusUpdatedAt: timestamp("status_updated_at"), // When status last changed
  scheduledAt: timestamp("scheduled_at"),
  sendTimeLocal: varchar("send_time_local", { length: 10 }), // Local time to send (e.g., "18:00" for 6PM in recipient's timezone)
  isTimezoneAware: boolean("is_timezone_aware").default(false), // When true, sends at sendTimeLocal in each recipient's timezone
  defaultTimezone: varchar("default_timezone", { length: 50 }).default("UTC"), // Fallback timezone for contacts without timezone set
  repeatSchedule: varchar("repeat_schedule", { length: 20 }), // none | daily | weekly | monthly | specific_days
  repeatDays: jsonb("repeat_days").$type<string[]>().default([]), // Days of week for specific_days: ["MON", "WED", "FRI"]
  repeatInterval: integer("repeat_interval").default(1), // Every X days/weeks/months (e.g., every 2 weeks)
  repeatLimit: integer("repeat_limit"), // Number of sends remaining (null = unlimited, decrements each send)
  repeatEndDate: timestamp("repeat_end_date"), // End date for repeat (alternative to repeatLimit)
  lastSendAt: timestamp("last_send_at"), // Tracks last send for repeat campaigns
  lastTimezoneRunDate: varchar("last_timezone_run_date", { length: 10 }), // YYYY-MM-DD of last timezone processing
  handleMissedWindow: varchar("handle_missed_window", { length: 20 }).default("wait_next_day"), // send_now | wait_next_day - what to do if local time already passed
  sentAt: timestamp("sent_at"),
  totalRecipients: integer("total_recipients").default(0),
  sentCount: integer("sent_count").default(0),
  deliveredCount: integer("delivered_count").default(0),
  openCount: integer("open_count").default(0),
  botOpenCount: integer("bot_open_count").default(0),
  clickCount: integer("click_count").default(0),
  bounceCount: integer("bounce_count").default(0),
  complaintCount: integer("complaint_count").default(0),
  unsubscribeCount: integer("unsubscribe_count").default(0),
  lastProcessedId: integer("last_processed_id").default(0), // Checkpoint: last queue item ID processed (for crash recovery)
  checkpointUpdatedAt: timestamp("checkpoint_updated_at"), // When checkpoint was last saved
  isPilotRun: boolean("is_pilot_run").default(false), // Pilot test mode: send to 10 test emails only
  pilotTestEmails: jsonb("pilot_test_emails").$type<string[]>().default([]), // Test email addresses for pilot run
  priority: integer("priority").default(0), // 0 = normal, 10 = high priority, -10 = low priority (throttled 2k/hr, paused when high active)
  dailySendLimit: integer("daily_send_limit"), // Max emails to send per day — null = unlimited. Used for multi-day spreading of large campaigns
  heroImageStrategy: varchar("hero_image_strategy", { length: 20 }).default("global"), // global | per_brand - whether to use same image for all brands or different per brand
  heroImageUrl: text("hero_image_url"), // Global hero image URL when heroImageStrategy is "global"
  brandHeroImages: jsonb("brand_hero_images").$type<Record<string, string>>().default({}), // Per-brand hero images: { "Brasil777": "url1", "America777": "url2" }
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertCampaignSchema = createInsertSchema(campaigns).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  sentAt: true,
  sentCount: true,
  deliveredCount: true,
  openCount: true,
  botOpenCount: true,
  clickCount: true,
  bounceCount: true,
  complaintCount: true,
  unsubscribeCount: true,
  totalRecipients: true,
  lastProcessedId: true,
  checkpointUpdatedAt: true,
});
export type InsertCampaign = z.infer<typeof insertCampaignSchema>;
export type Campaign = typeof campaigns.$inferSelect;

// =============================================
// SEND QUEUE
// =============================================
export const sendQueue = pgTable("send_queue", {
  id: serial("id").primaryKey(),
  campaignId: integer("campaign_id").references(() => campaigns.id),
  // T-9.5 #1 (2026-05-07): converted bigint→integer with real FK + ON DELETE CASCADE.
  // Migration: drizzle/migrations/manual_send_queue_fk_20260507.sql (applied 2026-05-07).
  // Closes the send_queue↔contacts orphan-leak race that storage.deleteContact /
  // storage.createQueueItem could only mitigate at the app layer.
  contactId: integer("contact_id").references(() => contacts.id, { onDelete: "cascade" }),
  nodeId: integer("node_id").references(() => nodes.id),
  sendingDomainId: integer("sending_domain_id").references(() => sendingDomains.id),
  status: varchar("status", { length: 50 }).default("queued").notNull(), // queued | processing | sent | delivered | failed | bounced | deferred | cancelled | expired
  priority: varchar("priority", { length: 20 }).default("normal"), // high | normal | low
  scheduledSendTime: timestamp("scheduled_send_time"),
  sentAt: timestamp("sent_at"),
  deliveredAt: timestamp("delivered_at"),
  bouncedAt: timestamp("bounced_at"),
  error: text("error"),
  providerMessageId: varchar("provider_message_id", { length: 255 }),
  providerName: varchar("provider_name", { length: 50 }),
  attempts: integer("attempts").default(0),
  // T003 / P2 (2026-05-19): non-breaking failure-class taxonomy. Stays NULL
  // for non-failed rows. When status='failed', server/utils/failure-class.ts
  // classifies into one of: failed_transport | suppressed | policy_blocked |
  // capacity_expired. SLO denominator counts ONLY failed_transport.
  // Migration: drizzle/migrations/manual_failure_class_20260519.sql.
  failureClass: text("failure_class"),
  source: varchar("source", { length: 50 }).default("campaign"), // campaign | brain_api
  correlationId: varchar("correlation_id", { length: 128 }), // x-correlation-id from Brain for upstream trace logging
  brainPayload: jsonb("brain_payload").$type<Record<string, unknown>>(),
  // Lease timestamp for the 'processing' state — set when claimQueueItems claims a row.
  // Used by resetStaleProcessingItems to reap stuck rows by lease age (NOT by created_at,
  // which would incorrectly requeue legitimately long-running batches and cause duplicate sends).
  processingStartedAt: timestamp("processing_started_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertSendQueueSchema = createInsertSchema(sendQueue).omit({
  id: true,
  createdAt: true,
  sentAt: true,
  error: true,
  providerMessageId: true,
  attempts: true,
});
export type InsertSendQueue = z.infer<typeof insertSendQueueSchema>;
export type SendQueue = typeof sendQueue.$inferSelect;

// =============================================
// EVENTS (opens, clicks, bounces, complaints)
// =============================================
export const events = pgTable("events", {
  id: serial("id").primaryKey(),
  eventType: varchar("event_type", { length: 50 }).notNull(), // sent | delivered | opened | clicked | bounced | complained | unsubscribed
  provider: varchar("provider", { length: 50 }),
  nodeId: integer("node_id").references(() => nodes.id),
  sendingDomainId: integer("sending_domain_id").references(() => sendingDomains.id),
  contactId: integer("contact_id").references(() => contacts.id),
  campaignId: integer("campaign_id").references(() => campaigns.id),
  sendQueueId: integer("send_queue_id").references(() => sendQueue.id),
  timestamp: timestamp("timestamp").defaultNow().notNull(),
  meta: jsonb("meta").$type<Record<string, unknown>>().default({}),
}, (t) => ({
  // Hot-path indexes (audit 2026-06-22). NOTE: on the large prod `events` table
  // create these CONCURRENTLY in a maintenance window — a plain `db:push`
  // CREATE INDEX takes a write lock. See docs/operations.md deploy notes.
  idxEventsSendQueueId: index("idx_events_send_queue_id").on(t.sendQueueId), // delivery-rate LEFT JOINs on send_queue_id
  idxEventsContactType: index("idx_events_contact_type").on(t.contactId, t.eventType), // per-contact engagement lookups
  idxEventsCampaignType: index("idx_events_campaign_type").on(t.campaignId, t.eventType), // campaign analytics rollups
  idxEventsSendingDomainType: index("idx_events_sending_domain_type").on(t.sendingDomainId, t.eventType), // domain health grouped counts
  idxEventsTimestamp: index("idx_events_timestamp").on(t.timestamp), // time-window dashboard queries
}));

export const insertEventSchema = createInsertSchema(events).omit({
  id: true,
});
export type InsertEvent = z.infer<typeof insertEventSchema>;
export type Event = typeof events.$inferSelect;

// =============================================
// EVENT INBOX (T-9.5 #2 — durable webhook event queue)
// Webhook handlers INSERT here synchronously (fast, narrow, well-indexed)
// before responding 200 to the provider. A background processor batches
// these rows into the events table. This closes the data-loss window
// where a VM crash between webhook 200 and events INSERT silently lost
// open/click/bounce telemetry.
// =============================================
export const eventInbox = pgTable("event_inbox", {
  id: serial("id").primaryKey(),
  eventType: varchar("event_type", { length: 50 }).notNull(),
  provider: varchar("provider", { length: 50 }),
  nodeId: integer("node_id"),
  sendingDomainId: integer("sending_domain_id"),
  contactId: integer("contact_id"),
  campaignId: integer("campaign_id"),
  sendQueueId: integer("send_queue_id"),
  meta: jsonb("meta").$type<Record<string, unknown>>().default({}),
  receivedAt: timestamp("received_at").defaultNow().notNull(),
  processedAt: timestamp("processed_at"),
  attemptCount: integer("attempt_count").default(0).notNull(),
  lastError: text("last_error"),
  status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | processed | dead
});

export const insertEventInboxSchema = createInsertSchema(eventInbox).omit({
  id: true,
  receivedAt: true,
  processedAt: true,
  attemptCount: true,
  lastError: true,
  status: true,
});
export type InsertEventInbox = z.infer<typeof insertEventInboxSchema>;
export type EventInbox = typeof eventInbox.$inferSelect;

// =============================================
// SUPPRESSION LIST
// =============================================
export const suppression = pgTable("suppression", {
  email: varchar("email", { length: 255 }).primaryKey(),
  reason: varchar("reason", { length: 255 }).notNull(), // bounce | complaint | manual | unsubscribed
  source: varchar("source", { length: 100 }), // campaign name or manual
  originalEventId: integer("original_event_id"),
  brandId: integer("brand_id"), // Multi-tenant: brand-specific unsubscribe (null = global for bounces/complaints)
  isGlobal: boolean("is_global").default(true).notNull(), // true for bounces/complaints, false for brand-specific unsubscribes
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertSuppressionSchema = createInsertSchema(suppression).omit({
  createdAt: true,
});
export type InsertSuppression = z.infer<typeof insertSuppressionSchema>;
export type Suppression = typeof suppression.$inferSelect;

// =============================================
// DOMAIN SUPPRESSION LIST (for blocking entire domains)
// =============================================
export const domainSuppression = pgTable("domain_suppression", {
  domain: varchar("domain", { length: 255 }).primaryKey(), // e.g., "spamtrap.com"
  reason: varchar("reason", { length: 255 }).notNull(), // high_bounce | spam_trap | manual
  source: varchar("source", { length: 100 }), // who added it
  bounceRate: numeric("bounce_rate", { precision: 5, scale: 2 }), // observed bounce rate
  emailCount: integer("email_count").default(0), // how many emails were affected
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertDomainSuppressionSchema = createInsertSchema(domainSuppression).omit({
  createdAt: true,
});
export type InsertDomainSuppression = z.infer<typeof insertDomainSuppressionSchema>;
export type DomainSuppression = typeof domainSuppression.$inferSelect;

// =============================================
// SOFT BOUNCE TRACKING (for escalation to GSL)
// =============================================
export const bounceTracking = pgTable("bounce_tracking", {
  id: serial("id").primaryKey(),
  // T-9.7 #1 (2026-05-07): UNIQUE so incrementSoftBounce can use ON CONFLICT.
  // Migration: drizzle/migrations/manual_bounce_unique_20260507.sql.
  email: varchar("email", { length: 255 }).notNull().unique(),
  consecutiveSoftBounces: integer("consecutive_soft_bounces").default(0).notNull(),
  lastBounceAt: timestamp("last_bounce_at"),
  lastBounceReason: text("last_bounce_reason"),
  lastSuccessAt: timestamp("last_success_at"),
  escalatedToGsl: boolean("escalated_to_gsl").default(false),
  escalatedAt: timestamp("escalated_at"),
});

export const insertBounceTrackingSchema = createInsertSchema(bounceTracking).omit({
  id: true,
});
export type InsertBounceTracking = z.infer<typeof insertBounceTrackingSchema>;
export type BounceTracking = typeof bounceTracking.$inferSelect;

// =============================================
// AUDIT LOG
// =============================================
export const auditLog = pgTable("audit_log", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  action: varchar("action", { length: 255 }).notNull(),
  objectType: varchar("object_type", { length: 255 }),
  objectId: integer("object_id"),
  beforeState: jsonb("before_state").$type<Record<string, unknown>>(),
  afterState: jsonb("after_state").$type<Record<string, unknown>>(),
  ipAddress: varchar("ip_address", { length: 50 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertAuditLogSchema = createInsertSchema(auditLog).omit({
  id: true,
  createdAt: true,
});
export type InsertAuditLog = z.infer<typeof insertAuditLogSchema>;
export type AuditLog = typeof auditLog.$inferSelect;

// =============================================
// RELATIONS
// =============================================
export const usersRelations = relations(users, ({ many }) => ({
  apiKeys: many(apiKeys),
  auditLogs: many(auditLog),
}));

export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
  user: one(users, {
    fields: [apiKeys.userId],
    references: [users.id],
  }),
}));

export const nodesRelations = relations(nodes, ({ many }) => ({
  sendingDomains: many(sendingDomains),
  ipPools: many(ipPools),
  poolIps: many(poolIps),
  sendQueue: many(sendQueue),
  events: many(events),
}));

export const sendingDomainsRelations = relations(sendingDomains, ({ one, many }) => ({
  node: one(nodes, {
    fields: [sendingDomains.nodeId],
    references: [nodes.id],
  }),
  sendQueue: many(sendQueue),
  events: many(events),
}));

export const ipPoolsRelations = relations(ipPools, ({ one }) => ({
  node: one(nodes, {
    fields: [ipPools.nodeId],
    references: [nodes.id],
  }),
}));

export const poolIpsRelations = relations(poolIps, ({ one }) => ({
  node: one(nodes, {
    fields: [poolIps.nodeId],
    references: [nodes.id],
  }),
}));

export const contactsRelations = relations(contacts, ({ many }) => ({
  listContacts: many(listContacts),
  sendQueue: many(sendQueue),
  events: many(events),
}));

export const listsRelations = relations(lists, ({ many }) => ({
  listContacts: many(listContacts),
  campaigns: many(campaigns),
}));

export const listContactsRelations = relations(listContacts, ({ one }) => ({
  list: one(lists, {
    fields: [listContacts.listId],
    references: [lists.id],
  }),
  contact: one(contacts, {
    fields: [listContacts.contactId],
    references: [contacts.id],
  }),
}));

export const segmentsRelations = relations(segments, ({ many }) => ({
  campaigns: many(campaigns),
}));

export const templatesRelations = relations(templates, ({ many }) => ({
  campaigns: many(campaigns),
}));

export const campaignsRelations = relations(campaigns, ({ one, many }) => ({
  template: one(templates, {
    fields: [campaigns.templateId],
    references: [templates.id],
  }),
  segment: one(segments, {
    fields: [campaigns.segmentId],
    references: [segments.id],
  }),
  list: one(lists, {
    fields: [campaigns.listId],
    references: [lists.id],
  }),
  sendQueue: many(sendQueue),
  events: many(events),
}));

export const sendQueueRelations = relations(sendQueue, ({ one, many }) => ({
  campaign: one(campaigns, {
    fields: [sendQueue.campaignId],
    references: [campaigns.id],
  }),
  contact: one(contacts, {
    fields: [sendQueue.contactId],
    references: [contacts.id],
  }),
  node: one(nodes, {
    fields: [sendQueue.nodeId],
    references: [nodes.id],
  }),
  sendingDomain: one(sendingDomains, {
    fields: [sendQueue.sendingDomainId],
    references: [sendingDomains.id],
  }),
  events: many(events),
}));

export const eventsRelations = relations(events, ({ one }) => ({
  node: one(nodes, {
    fields: [events.nodeId],
    references: [nodes.id],
  }),
  sendingDomain: one(sendingDomains, {
    fields: [events.sendingDomainId],
    references: [sendingDomains.id],
  }),
  contact: one(contacts, {
    fields: [events.contactId],
    references: [contacts.id],
  }),
  campaign: one(campaigns, {
    fields: [events.campaignId],
    references: [campaigns.id],
  }),
  sendQueue: one(sendQueue, {
    fields: [events.sendQueueId],
    references: [sendQueue.id],
  }),
}));

export const auditLogRelations = relations(auditLog, ({ one }) => ({
  user: one(users, {
    fields: [auditLog.userId],
    references: [users.id],
  }),
}));

// =============================================
// DMARC MAILBOXES (for automated report collection)
// Note: IMAP credentials stored in environment variables for security:
// DMARC_IMAP_HOST, DMARC_IMAP_USER, DMARC_IMAP_PASSWORD
// =============================================
export const dmarcMailboxes = pgTable("dmarc_mailboxes", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  imapFolder: varchar("imap_folder", { length: 100 }).default("INBOX"),
  domainFilter: varchar("domain_filter", { length: 255 }), // Optional: only process reports for this domain
  lastCheckTime: timestamp("last_check_time"),
  lastSeenUid: integer("last_seen_uid").default(0),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertDmarcMailboxSchema = createInsertSchema(dmarcMailboxes).omit({
  id: true,
  createdAt: true,
  lastCheckTime: true,
  lastSeenUid: true,
});
export type InsertDmarcMailbox = z.infer<typeof insertDmarcMailboxSchema>;
export type DmarcMailbox = typeof dmarcMailboxes.$inferSelect;

// =============================================
// DMARC AGGREGATE REPORTS
// =============================================
export const dmarcReports = pgTable("dmarc_reports", {
  id: serial("id").primaryKey(),
  reportId: varchar("report_id", { length: 255 }).notNull().unique(),
  orgName: varchar("org_name", { length: 255 }),
  email: varchar("email", { length: 255 }),
  domain: varchar("domain", { length: 255 }).notNull(),
  dateRangeBegin: timestamp("date_range_begin"),
  dateRangeEnd: timestamp("date_range_end"),
  policyDomain: varchar("policy_domain", { length: 255 }),
  policyAdkim: varchar("policy_adkim", { length: 10 }),
  policyAspf: varchar("policy_aspf", { length: 10 }),
  policyP: varchar("policy_p", { length: 20 }),
  policyPct: integer("policy_pct"),
  totalMessages: integer("total_messages").default(0),
  passedMessages: integer("passed_messages").default(0),
  failedMessages: integer("failed_messages").default(0),
  mailboxId: integer("mailbox_id").references(() => dmarcMailboxes.id),
  rawXml: text("raw_xml"),
  receivedAt: timestamp("received_at").defaultNow().notNull(),
});

export const insertDmarcReportSchema = createInsertSchema(dmarcReports).omit({
  id: true,
  receivedAt: true,
});
export type InsertDmarcReport = z.infer<typeof insertDmarcReportSchema>;
export type DmarcReport = typeof dmarcReports.$inferSelect;

// =============================================
// DMARC SOURCE STATISTICS (per-IP breakdown)
// =============================================
export const dmarcSourceStats = pgTable("dmarc_source_stats", {
  id: serial("id").primaryKey(),
  reportId: integer("report_id").references(() => dmarcReports.id).notNull(),
  sourceIp: varchar("source_ip", { length: 45 }).notNull(),
  reverseDns: varchar("reverse_dns", { length: 255 }),
  count: integer("count").default(0),
  disposition: varchar("disposition", { length: 20 }),
  spfResult: varchar("spf_result", { length: 20 }),
  dkimResult: varchar("dkim_result", { length: 20 }),
  spfAligned: boolean("spf_aligned").default(false),
  dkimAligned: boolean("dkim_aligned").default(false),
  headerFrom: varchar("header_from", { length: 255 }),
});

export const insertDmarcSourceStatSchema = createInsertSchema(dmarcSourceStats).omit({
  id: true,
});
export type InsertDmarcSourceStat = z.infer<typeof insertDmarcSourceStatSchema>;
export type DmarcSourceStat = typeof dmarcSourceStats.$inferSelect;

// =============================================
// DASHBOARD STATISTICS TYPE (computed, not stored)
// =============================================
export type DashboardStats = {
  emailsSentToday: number;
  emailsSentThisWeek: number;
  deliveryRate: number;
  openRate: number;
  clickRate: number;
  bounceRate: number;
  complaintRate: number;
  activeCampaigns: number;
  activeNodes: number;
  warmingDomains: number;
  queuedEmails: number;
  suppressedContacts: number;
};

// =============================================
// WARMUP PLAN UTILITY
// =============================================
/**
 * Send-count based warmup schedule.
 * "step" advances based on cumulative emails sent, NOT calendar days.
 * If no emails are sent on a given day, the step doesn't advance.
 * Step advances when cumulative sends reach the threshold for the current step.
 * 
 * Returns the daily sending limit for the given warmup step.
 */
export function getWarmupDailyLimit(step: number): number {
  if (step <= 0) return 0;
  if (step === 1) return 500;
  if (step === 2) return 1000;
  if (step === 3) return 2000;
  if (step === 4) return 3000;
  if (step === 5) return 5000;
  if (step === 6) return 7500;
  if (step === 7) return 10000;
  if (step === 8) return 15000;
  if (step === 9) return 20000;
  if (step === 10) return 25000;
  return 35000; // Fully warmed up
}

// =============================================
// INFRASTRUCTURE AUDIT RUNS
// =============================================
export const infraAuditRuns = pgTable("infra_audit_runs", {
  id: serial("id").primaryKey(),
  runType: varchar("run_type", { length: 50 }).default("daily").notNull(),
  status: varchar("status", { length: 50 }).default("completed").notNull(),
  totalNodes: integer("total_nodes").default(0).notNull(),
  healthyNodes: integer("healthy_nodes").default(0).notNull(),
  warningNodes: integer("warning_nodes").default(0).notNull(),
  criticalNodes: integer("critical_nodes").default(0).notNull(),
  totalDomains: integer("total_domains").default(0).notNull(),
  domainsHealthy: integer("domains_healthy").default(0).notNull(),
  totalIps: integer("total_ips").default(0).notNull(),
  ipsHealthy: integer("ips_healthy").default(0).notNull(),
  actionsTaken: jsonb("actions_taken").$type<{ action: string; target: string; reason: string }[]>().default([]),
  findings: jsonb("findings").$type<{ severity: string; message: string; target: string }[]>().default([]),
  recommendations: jsonb("recommendations").$type<string[]>().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertInfraAuditRunSchema = createInsertSchema(infraAuditRuns).omit({
  id: true,
  createdAt: true,
});
export type InsertInfraAuditRun = z.infer<typeof insertInfraAuditRunSchema>;
export type InfraAuditRun = typeof infraAuditRuns.$inferSelect;

// =============================================
// IP REPUTATION SCORES
// =============================================
export const ipReputationScores = pgTable("ip_reputation_scores", {
  id: serial("id").primaryKey(),
  nodeId: integer("node_id").references(() => nodes.id),
  ipAddress: varchar("ip_address", { length: 45 }).notNull(),
  overallScore: integer("overall_score").default(50).notNull(),
  deliveryScore: integer("delivery_score").default(50).notNull(),
  bounceScore: integer("bounce_score").default(100).notNull(),
  complaintScore: integer("complaint_score").default(100).notNull(),
  blacklistScore: integer("blacklist_score").default(100).notNull(),
  connectionScore: integer("connection_score").default(100).notNull(),
  engagementScore: integer("engagement_score").default(50).notNull(),
  blacklistHits: jsonb("blacklist_hits").$type<string[]>().default([]),
  factorBreakdown: jsonb("factor_breakdown").$type<Record<string, { score: number; weight: number; detail: string }>>().default({}),
  trend: varchar("trend", { length: 20 }).default("stable").notNull(),
  lastEvaluatedAt: timestamp("last_evaluated_at").defaultNow().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertIpReputationScoreSchema = createInsertSchema(ipReputationScores).omit({
  id: true,
  createdAt: true,
});
export type InsertIpReputationScore = z.infer<typeof insertIpReputationScoreSchema>;
export type IpReputationScore = typeof ipReputationScores.$inferSelect;

// =============================================
// IP ACTIONS LOG (drain/replace/add history)
// =============================================
export const ipActions = pgTable("ip_actions", {
  id: serial("id").primaryKey(),
  nodeId: integer("node_id").references(() => nodes.id),
  ipAddress: varchar("ip_address", { length: 45 }),
  action: varchar("action", { length: 50 }).notNull(),
  reason: text("reason"),
  previousScore: integer("previous_score"),
  automatedAction: boolean("automated_action").default(false).notNull(),
  result: varchar("result", { length: 50 }).default("success").notNull(),
  details: jsonb("details").$type<Record<string, any>>().default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertIpActionSchema = createInsertSchema(ipActions).omit({
  id: true,
  createdAt: true,
});
export type InsertIpAction = z.infer<typeof insertIpActionSchema>;
export type IpAction = typeof ipActions.$inferSelect;

// =============================================
// DOMAIN HEALTH EVENTS
// =============================================
export const domainHealthEvents = pgTable("domain_health_events", {
  id: serial("id").primaryKey(),
  domainId: integer("domain_id").references(() => sendingDomains.id),
  eventType: varchar("event_type", { length: 50 }).notNull(), // health_check | auto_pause | auto_resume | dns_failure | reputation_drop
  previousStatus: varchar("previous_status", { length: 50 }),
  newStatus: varchar("new_status", { length: 50 }),
  healthScore: integer("health_score"),
  details: jsonb("details").$type<Record<string, any>>().default({}),
  automatedAction: boolean("automated_action").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertDomainHealthEventSchema = createInsertSchema(domainHealthEvents).omit({
  id: true,
  createdAt: true,
});
export type InsertDomainHealthEvent = z.infer<typeof insertDomainHealthEventSchema>;
export type DomainHealthEvent = typeof domainHealthEvents.$inferSelect;

// =============================================
// AUTOMATION RULES
// =============================================
export const automationRules = pgTable("automation_rules", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  ruleType: varchar("rule_type", { length: 50 }).notNull(), // ip_drain | ip_promote | domain_pause | domain_resume | reserve_warmup
  enabled: boolean("enabled").default(true).notNull(),
  conditions: jsonb("conditions").$type<{ metric: string; operator: string; threshold: number }[]>().default([]),
  actions: jsonb("actions").$type<{ type: string; params: Record<string, any> }[]>().default([]),
  cooldownMinutes: integer("cooldown_minutes").default(60).notNull(),
  lastTriggeredAt: timestamp("last_triggered_at"),
  triggerCount: integer("trigger_count").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertAutomationRuleSchema = createInsertSchema(automationRules).omit({
  id: true,
  createdAt: true,
  triggerCount: true,
  lastTriggeredAt: true,
});
export type InsertAutomationRule = z.infer<typeof insertAutomationRuleSchema>;
export type AutomationRule = typeof automationRules.$inferSelect;

/**
 * Get the cumulative send threshold needed to advance FROM the given step TO the next.
 * The node must send at least this many total emails before advancing to the next step.
 */
export function getWarmupStepThreshold(step: number): number {
  if (step <= 0) return 0;
  if (step === 1) return 500;      // Send 500 total → advance to step 2
  if (step === 2) return 1500;     // Send 1500 total → advance to step 3
  if (step === 3) return 3500;     // Send 3500 total → advance to step 4
  if (step === 4) return 6500;     // Send 6500 total → advance to step 5
  if (step === 5) return 11500;    // Send 11500 total → advance to step 6
  if (step === 6) return 19000;    // Send 19000 total → advance to step 7
  if (step === 7) return 29000;    // Send 29000 total → advance to step 8
  if (step === 8) return 44000;    // Send 44000 total → advance to step 9
  if (step === 9) return 64000;    // Send 64000 total → advance to step 10
  if (step === 10) return 89000;   // Send 89000 total → fully warmed up
  return Infinity;                 // Already fully warmed
}

// =============================================
// DAILY DELIVERY REPORTS
// =============================================
export const dailyReports = pgTable("daily_reports", {
  id: serial("id").primaryKey(),
  reportDate: timestamp("report_date").notNull(),
  totalSent: integer("total_sent").default(0).notNull(),
  totalDelivered: integer("total_delivered").default(0).notNull(),
  totalBounced: integer("total_bounced").default(0).notNull(),
  totalOpened: integer("total_opened").default(0).notNull(),
  totalClicked: integer("total_clicked").default(0).notNull(),
  totalSuppressed: integer("total_suppressed").default(0).notNull(),
  totalFailed: integer("total_failed").default(0).notNull(),
  openRate: numeric("open_rate", { precision: 5, scale: 2 }),
  clickRate: numeric("click_rate", { precision: 5, scale: 2 }),
  bounceRate: numeric("bounce_rate", { precision: 5, scale: 2 }),
  suppressionRate: numeric("suppression_rate", { precision: 5, scale: 2 }),
  byBrand: jsonb("by_brand"),
  byIsp: jsonb("by_isp"),
  byNode: jsonb("by_node"),
  recommendations: text("recommendations"),
  healthScore: integer("health_score"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertDailyReportSchema = createInsertSchema(dailyReports).omit({
  id: true,
  createdAt: true,
});
export type InsertDailyReport = z.infer<typeof insertDailyReportSchema>;
export type DailyReport = typeof dailyReports.$inferSelect;

// =============================================
// DELIVERY TEST RESULTS (Gmail Inbox Placement)
// =============================================
export const deliveryTestRuns = pgTable("delivery_test_runs", {
  id: serial("id").primaryKey(),
  runId: varchar("run_id", { length: 100 }).notNull(),
  mode: varchar("mode", { length: 20 }).notNull(),
  targetEmail: varchar("target_email", { length: 255 }).notNull(),
  fromEmail: varchar("from_email", { length: 255 }).notNull(),
  totalNodes: integer("total_nodes").notNull(),
  nodesInbox: integer("nodes_inbox").default(0).notNull(),
  nodesSpam: integer("nodes_spam").default(0).notNull(),
  nodesNotFound: integer("nodes_not_found").default(0).notNull(),
  nodesFailed: integer("nodes_failed").default(0).notNull(),
  inboxRate: numeric("inbox_rate", { precision: 5, scale: 2 }),
  overallStatus: varchar("overall_status", { length: 20 }).notNull(),
  triggered: varchar("triggered", { length: 20 }).default("manual").notNull(),
  durationMs: integer("duration_ms"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertDeliveryTestRunSchema = createInsertSchema(deliveryTestRuns).omit({
  id: true,
  createdAt: true,
});
export type InsertDeliveryTestRun = z.infer<typeof insertDeliveryTestRunSchema>;
export type DeliveryTestRun = typeof deliveryTestRuns.$inferSelect;

export const deliveryTestResults = pgTable("delivery_test_results", {
  id: serial("id").primaryKey(),
  runId: varchar("run_id", { length: 100 }).notNull(),
  nodeId: integer("node_id").notNull(),
  nodeName: varchar("node_name", { length: 100 }).notNull(),
  nodeHost: varchar("node_host", { length: 255 }),
  smtpSendSuccess: boolean("smtp_send_success").notNull(),
  smtpError: text("smtp_error"),
  deliveryStatus: varchar("delivery_status", { length: 30 }).notNull(),
  deliveryFolder: varchar("delivery_folder", { length: 50 }),
  messageId: text("message_id"),
  dkimVerified: boolean("dkim_verified"),
  spfResult: varchar("spf_result", { length: 50 }),
  authResults: text("auth_results"),
  durationMs: integer("duration_ms"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertDeliveryTestResultSchema = createInsertSchema(deliveryTestResults).omit({
  id: true,
  createdAt: true,
});
export type InsertDeliveryTestResult = z.infer<typeof insertDeliveryTestResultSchema>;
export type DeliveryTestResult = typeof deliveryTestResults.$inferSelect;

// =============================================
// T-OVH-10: NODE SEED SCORES (per-IP daily inbox-placement scoring)
// =============================================
// One row per (node, seed-account, sweep) — granular history for fast
// 7d / 30d rolling aggregation in /api/v1/ovh/health and the auto-pause
// logic that lands in T-OVH-11. Separate from delivery_test_results so
// we can evolve scoring (per-ISP, per-domain) without churning the
// delivery-test UI's shape.
export const nodeSeedScores = pgTable("node_seed_scores", {
  id: serial("id").primaryKey(),
  nodeId: integer("node_id").notNull(),
  runId: varchar("run_id", { length: 100 }).notNull(),
  seedAccount: varchar("seed_account", { length: 255 }).notNull(),
  recipientIsp: varchar("recipient_isp", { length: 50 }).default("gmail").notNull(),
  // delivery_status mirrors delivery_test_results.delivery_status:
  //   delivered_inbox | delivered_spam | not_found | check_failed | pending
  deliveryStatus: varchar("delivery_status", { length: 30 }).notNull(),
  smtpSendSuccess: boolean("smtp_send_success").notNull(),
  triggered: varchar("triggered", { length: 20 }).default("ovh-sweep").notNull(),
  durationMs: integer("duration_ms"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export const insertNodeSeedScoreSchema = createInsertSchema(nodeSeedScores).omit({
  id: true,
  createdAt: true,
});
export type InsertNodeSeedScore = z.infer<typeof insertNodeSeedScoreSchema>;
export type NodeSeedScore = typeof nodeSeedScores.$inferSelect;

// =============================================
// SYSTEM SETTINGS (Key-Value Store for state persistence)
// =============================================
export const systemSettings = pgTable("system_settings", {
  key: varchar("key", { length: 255 }).primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type SystemSetting = typeof systemSettings.$inferSelect;

// =============================================
// ISP THROTTLE STATE (Persistence for restart survival)
// =============================================
export const ispThrottleState = pgTable("isp_throttle_state", {
  id: serial("id").primaryKey(),
  nodeIsp: varchar("node_isp", { length: 100 }).notNull().unique(),
  hourlyCount: integer("hourly_count").default(0).notNull(),
  dailyCount: integer("daily_count").default(0).notNull(),
  hourlyResetAt: bigint("hourly_reset_at", { mode: "number" }).default(0).notNull(),
  dailyResetAt: bigint("daily_reset_at", { mode: "number" }).default(0).notNull(),
  lastSendAt: bigint("last_send_at", { mode: "number" }).default(0).notNull(),
  throttleEvents: integer("throttle_events").default(0).notNull(),
  backoffUntil: bigint("backoff_until", { mode: "number" }).default(0).notNull(),
  consecutiveThrottles: integer("consecutive_throttles").default(0).notNull(),
  // G10 (2026-05-08): per-(node,isp) first send timestamp for cold ramp.
  // 0 = unset / legacy pair; ramp only applies when > 0 AND days elapsed < ramp window.
  firstSendAt: bigint("first_send_at", { mode: "number" }).default(0).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type IspThrottleState = typeof ispThrottleState.$inferSelect;

// =============================================
// IDEMPOTENCY KEYS — request dedup with 24h cached responses
// =============================================
export const idempotencyKeys = pgTable("idempotency_keys", {
  key: varchar("key", { length: 255 }).primaryKey(),
  endpoint: varchar("endpoint", { length: 100 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  responseStatus: integer("response_status").notNull(),
  responseBody: jsonb("response_body").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at").notNull(),
});
export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;

// =============================================
// BRAIN CALLBACK OUTBOX — persistent retry queue for upstream notifications
// =============================================
export const brainCallbackOutbox = pgTable("brain_callback_outbox", {
  id: serial("id").primaryKey(),
  callbackUrl: text("callback_url").notNull(),
  eventType: varchar("event_type", { length: 50 }).notNull(),
  correlationId: varchar("correlation_id", { length: 128 }),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  status: varchar("status", { length: 20 }).default("pending").notNull(), // pending | sent | failed
  attempts: integer("attempts").default(0).notNull(),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  sentAt: timestamp("sent_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export const insertBrainCallbackOutboxSchema = createInsertSchema(brainCallbackOutbox).omit({
  id: true, status: true, attempts: true, lastError: true, sentAt: true, createdAt: true,
});
export type InsertBrainCallbackOutbox = z.infer<typeof insertBrainCallbackOutboxSchema>;
export type BrainCallbackOutbox = typeof brainCallbackOutbox.$inferSelect;

// =============================================
// WEBHOOK EVENTS — idempotent inbound webhook ingestion (provider event dedup)
// =============================================
export const webhookEvents = pgTable("webhook_events", {
  id: serial("id").primaryKey(),
  provider: varchar("provider", { length: 50 }).notNull(), // ses | mailgun | smtp
  providerEventId: varchar("provider_event_id", { length: 255 }).notNull(),
  eventType: varchar("event_type", { length: 50 }).notNull(),
  rawPayload: jsonb("raw_payload").$type<Record<string, unknown>>().notNull(),
  receivedAt: timestamp("received_at").defaultNow().notNull(),
}, (t) => ({
  uniqProviderEvent: unique("uniq_webhook_provider_event").on(t.provider, t.providerEventId),
}));
export type WebhookEvent = typeof webhookEvents.$inferSelect;

// =============================================
// PROMOTION SENDS — per-recipient "sent feed" with full rendered body
// (B-PROMO 2026-05-22). 30-day retention via promotion-sends-sweeper.
// All campaign types are recorded (transactional + promotional) — name
// kept generic-but-product-recognized ("Promotions Feed" in the UI).
// Storage cost at current fleet: ~25KB/row × 30k/day × 30d ≈ 22 GB.
// =============================================
export const promotionSends = pgTable("promotion_sends", {
  id: serial("id").primaryKey(),
  sendQueueId: integer("send_queue_id"),
  campaignId: integer("campaign_id"),
  templateId: integer("template_id"),
  brandId: integer("brand_id"),
  nodeId: integer("node_id"),
  contactId: integer("contact_id"),
  recipientEmail: varchar("recipient_email", { length: 320 }).notNull(),
  fromEmail: varchar("from_email", { length: 320 }),
  subject: text("subject"),
  htmlBody: text("html_body"),
  textBody: text("text_body"),
  provider: varchar("provider", { length: 50 }),
  providerMessageId: varchar("provider_message_id", { length: 255 }),
  sentAt: timestamp("sent_at").defaultNow().notNull(),
}, (t) => ({
  idxSentAt: index("idx_promotion_sends_sent_at").on(t.sentAt),
  idxCampaign: index("idx_promotion_sends_campaign_id").on(t.campaignId),
  idxBrand: index("idx_promotion_sends_brand_id").on(t.brandId),
  idxRecipient: index("idx_promotion_sends_recipient").on(t.recipientEmail),
}));
export const insertPromotionSendSchema = createInsertSchema(promotionSends).omit({
  id: true, sentAt: true,
});
export type InsertPromotionSend = z.infer<typeof insertPromotionSendSchema>;
export type PromotionSend = typeof promotionSends.$inferSelect;

/**
 * Calculate the correct warmup step based on cumulative total sends.
 * This is the authoritative function - step is derived from total sends.
 */
export function getWarmupStepFromTotalSent(totalSent: number): number {
  if (totalSent >= 89000) return 11; // Fully warmed
  if (totalSent >= 64000) return 10;
  if (totalSent >= 44000) return 9;
  if (totalSent >= 29000) return 8;
  if (totalSent >= 19000) return 7;
  if (totalSent >= 11500) return 6;
  if (totalSent >= 6500) return 5;
  if (totalSent >= 3500) return 4;
  if (totalSent >= 1500) return 3;
  if (totalSent >= 500) return 2;
  return 1;
}
