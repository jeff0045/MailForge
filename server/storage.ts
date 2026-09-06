import { eq, desc, sql, and, gte, lte, gt, lt, or, isNull, isNotNull, ilike, inArray } from "drizzle-orm";
import { db } from "./db";

// S8 helper (2026-05-07): best-effort post-commit audit writer. Used by
// updateCampaign / tryTransitionCampaignStatus / tryClaimCampaignForSending.
// Postgres aborts the whole transaction on any statement error, so the
// audit insert MUST run outside the main tx — otherwise an audit-write
// failure would silently roll back the state change. Fire-and-forget;
// failures are logged but never propagated. Each row is a single
// independent INSERT that runs on its own connection from the pool.
function writeCampaignStatusAudit(args: {
  campaignId: number;
  beforeStatus: string;
  afterStatus: string;
  beforeName?: string;
  afterName?: string;
  path: string;
}): void {
  // Don't await — caller returns the updated row to its caller before
  // this resolves. If the process crashes between commit and audit
  // insert, we lose the audit row but never the state change. That is
  // the correct trade-off (state-change correctness > audit completeness).
  void (async () => {
    try {
      const { auditLog: auditLogTable } = await import("@shared/schema");
      await db.insert(auditLogTable).values({
        userId: null,
        action: `campaign_status_${args.afterStatus}`,
        objectType: "campaign",
        objectId: args.campaignId,
        beforeState: { status: args.beforeStatus, name: args.beforeName },
        afterState: { status: args.afterStatus, name: args.afterName },
        ipAddress: args.path,
      });
    } catch (e) {
      console.warn(`[audit] ${args.path} post-commit audit insert failed for campaign ${args.campaignId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  })();
}
import {
  users, insertUserSchema, type User, type InsertUser,
  brands, type Brand, type InsertBrand,
  nodes, type Node, type InsertNode,
  sendingDomains, type SendingDomain, type InsertSendingDomain,
  campaigns, type Campaign, type InsertCampaign,
  templates, type Template, type InsertTemplate,
  contacts, type Contact, type InsertContact,
  contactImports, type ContactImport, type InsertContactImport,
  contactBrandSubscriptions, type ContactBrandSubscription, type InsertContactBrandSubscription,
  lists, type List, type InsertList,
  listContacts, type ListContact, type InsertListContact,
  segments, type Segment, type InsertSegment,
  segmentContacts, type SegmentContact, type InsertSegmentContact,
  sendQueue, type SendQueue, type InsertSendQueue,
  events, type Event, type InsertEvent,
  suppression, type Suppression, type InsertSuppression,
  promotionSends, type PromotionSend, type InsertPromotionSend,
  domainSuppression, type DomainSuppression, type InsertDomainSuppression,
  bounceTracking, type BounceTracking, type InsertBounceTracking,
  apiKeys, type ApiKey, type InsertApiKey,
  auditLog,
  routingRules, type RoutingRule, type InsertRoutingRule,
  ipPools, type IpPool, type InsertIpPool,
  poolIps, type PoolIp, type InsertPoolIp, getIpWarmupDailyLimit,
  dmarcMailboxes, type DmarcMailbox, type InsertDmarcMailbox,
  dmarcReports, type DmarcReport, type InsertDmarcReport,
  dmarcSourceStats, type DmarcSourceStat, type InsertDmarcSourceStat,
  promotions, type Promotion, type InsertPromotion,
  bonuses, type Bonus, type InsertBonus,
  cashbacks, type Cashback, type InsertCashback,
  weeklyBrandHealth, type WeeklyBrandHealth, type InsertWeeklyBrandHealth,
  vipRetentionAlerts, type VipRetentionAlert, type InsertVipRetentionAlert,
  ftdGoldenHourSequences, type FtdGoldenHourSequence, type InsertFtdGoldenHourSequence,
  escalationLifecycles, type EscalationLifecycle, type InsertEscalationLifecycle,
  escalationEmails, type EscalationEmail, type InsertEscalationEmail,
  contactLifecycleEvents, type ContactLifecycleEvent, type InsertContactLifecycleEvent,
  type LifecycleType,
  type DashboardStats,
  deliveryTestRuns, type DeliveryTestRun, type InsertDeliveryTestRun,
  deliveryTestResults, type InsertDeliveryTestResult,
  nodeSeedScores, type NodeSeedScore, type InsertNodeSeedScore,
  systemSettings, type SystemSetting,
  ispThrottleState, type IspThrottleState,
} from "@shared/schema";

type DeliveryTestResultRecord = typeof deliveryTestResults.$inferSelect;
import crypto from "crypto";
import { classifyFailure } from "./utils/failure-class";

interface DashboardTrendData {
  date: string;
  sent: number;
  delivered: number;
  opened: number;
}

// Analytics types
export interface AnalyticsOverview {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  deliveryRate: number;
  openRate: number;
  clickRate: number;
  bounceRate: number;
  complaintRate: number;
  throughputPerHour: number;
}

export interface DomainHealthScore {
  id: number;
  domain: string;
  healthScore: number;
  spfStatus: string;
  dkimStatus: string;
  dmarcStatus: string;
  warmupStatus: string;
  warmupDay: number;
  sentToday: number;
  dailyLimit: number;
  deliveryRate: number;
  bounceRate: number;
  complaintRate: number;
  lastChecked: Date | null;
}

export interface EngagementDataPoint {
  timestamp: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
}

export interface ProviderMetric {
  provider: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  deliveryRate: number;
  openRate: number;
  clickRate: number;
  avgResponseTime: number;
}

export interface CampaignMetric {
  id: number;
  name: string;
  status: string;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  openRate: number;
  clickRate: number;
  deliveryRate: number;
}

export interface BrandAnalytics {
  brandId: number;
  brandName: string;
  totalUsers: number;
  leads: number;         // financialSegment = 'Lead'
  depositors: number;    // financialSegment = 'Depositor'
  vips: number;          // financialSegment = 'VIP'
  bonusHunters: number;  // financialSegment = 'BonusHunter' (bonus/deposit ratio > 50%)
  inactiveUsers: number; // leadScore < 10
  atRiskVips: number;    // VIPs with no interaction in 7 days
  totalRevenue: string;  // Sum of totalDeposited (Gross Revenue)
  totalBonuses: string;  // Sum of totalBonuses
  totalCashback: string; // Sum of totalCashback
  netGamingRevenue: string; // NGR = Gross - Bonuses - Cashback
  revenuePerUser: string;
  ngrPerUser: string;    // NGR per user
  conversionRate: string; // (depositors + vips) / totalUsers * 100
}

export interface IStorage {
  // Dashboard
  getDashboardStats(options?: {startDate?: Date; endDate?: Date; brandId?: number}): Promise<DashboardStats & {trends: {deliveryTrend: number; openTrend: number; bounceTrend: number; sentTrend: number}}>;
  getDashboardTrends(): Promise<DashboardTrendData[]>;
  
  // Analytics
  getAnalyticsOverview(startDate: Date, brandId?: number): Promise<AnalyticsOverview>;
  getDomainHealthScores(): Promise<DomainHealthScore[]>;
  getEngagementTimeline(startDate: Date, intervalMinutes: number, brandId?: number): Promise<EngagementDataPoint[]>;
  getProviderPerformance(startDate: Date): Promise<ProviderMetric[]>;
  getCampaignPerformance(limit: number): Promise<CampaignMetric[]>;
  
  // Brands
  getBrands(): Promise<Brand[]>;
  getBrand(id: number): Promise<Brand | undefined>;
  createBrand(brand: InsertBrand): Promise<Brand>;
  updateBrand(id: number, data: Partial<Brand>): Promise<Brand | undefined>;
  deleteBrand(id: number): Promise<void>;
  getBrandAnalytics(): Promise<BrandAnalytics[]>;
  getAtRiskContacts(brandId?: number): Promise<{ atRiskVips: Contact[]; inactiveContacts: Contact[]; lowConversionBrands: BrandAnalytics[] }>;
  
  // Nodes
  getNodes(): Promise<Node[]>;
  getNode(id: number): Promise<Node | undefined>;
  getNodePerformanceStats(options?: {startDate?: Date; endDate?: Date}): Promise<{nodeId: number; nodeName: string; sent: number; opens: number; clicks: number; bounces: number; openRate: number; clickRate: number}[]>;
  getCampaignNodeStats(campaignId: number): Promise<{nodeId: number; nodeName: string; sent: number; opens: number; clicks: number; bounces: number; openRate: number; clickRate: number; botOpens: number; realOpens: number; realOpenRate: number}[]>;
  createNode(node: InsertNode): Promise<Node>;
  updateNode(id: number, data: Partial<Node>, context?: { userId?: number | null; ipAddress?: string | null; actor?: string | null }): Promise<Node | undefined>;
  incrementNodeSentCounters(id: number): Promise<void>;
  incrementDomainSentCounter(id: number): Promise<void>;
  deleteNode(id: number): Promise<void>;
  
  // Sending Domains
  getDomains(): Promise<SendingDomain[]>;
  getDomain(id: number): Promise<SendingDomain | undefined>;
  createDomain(domain: InsertSendingDomain): Promise<SendingDomain>;
  updateDomain(id: number, data: Partial<SendingDomain>): Promise<SendingDomain | undefined>;
  deleteDomain(id: number): Promise<void>;
  
  // Campaigns
  getCampaigns(): Promise<Campaign[]>;
  getCampaign(id: number): Promise<Campaign | undefined>;
  createCampaign(campaign: InsertCampaign): Promise<Campaign>;
  updateCampaign(id: number, data: Partial<Campaign>): Promise<Campaign | undefined>;
  tryTransitionCampaignStatus(id: number, fromStatus: string, toStatus: string): Promise<Campaign | undefined>;
  tryClaimCampaignForSending(id: number, fromStatus: string): Promise<Campaign | undefined>;
  updateCampaignCheckpoint(id: number, lastProcessedId: number): Promise<boolean>;
  deleteCampaign(id: number): Promise<void>;
  
  // Templates
  getTemplates(): Promise<Template[]>;
  getTemplate(id: number): Promise<Template | undefined>;
  createTemplate(template: InsertTemplate): Promise<Template>;
  updateTemplate(id: number, data: Partial<Template>): Promise<Template | undefined>;
  deleteTemplate(id: number): Promise<void>;
  
  // Contacts
  getContacts(options?: { limit?: number; offset?: number; brandId?: number; search?: string }): Promise<{ contacts: Contact[]; total: number }>;
  getAllContacts(brandId?: number): Promise<Contact[]>;
  getContact(id: number): Promise<Contact | undefined>;
  getContactByEmail(email: string): Promise<Contact | undefined>;
  getContactByEmailAndBrand(email: string, brandId: number | null): Promise<Contact | undefined>;
  getContactByExternalIdAndBrand(externalUserId: string, brandId: number): Promise<Contact | undefined>;
  getContactByExternalUserId(externalUserId: string): Promise<Contact | undefined>;
  createContact(contact: InsertContact): Promise<Contact>;
  updateContact(id: number, data: Partial<Contact>): Promise<Contact | undefined>;
  deleteContact(id: number): Promise<void>;
  
  // Contact Analytics
  getLeaderboard(limit?: number, country?: string): Promise<Contact[]>;
  getContactHealthStats(): Promise<{ active: number; inactive: number; blacklisted: number; other: number }>;
  recordOpen(contactId: number, campaignId?: number, isBot?: boolean, extraMeta?: Record<string, unknown>): Promise<void>;
  recordClick(contactId: number, campaignId?: number, extraMeta?: Record<string, unknown>): Promise<void>;
  applyWeeklyDecay(): Promise<number>;
  markInactiveContacts(daysThreshold: number): Promise<number>;
  
  // Lists
  getLists(): Promise<List[]>;
  getList(id: number): Promise<List | undefined>;
  createList(list: InsertList): Promise<List>;
  updateList(id: number, data: Partial<List>): Promise<List | undefined>;
  deleteList(id: number): Promise<void>;
  
  // Segments
  getSegments(): Promise<Segment[]>;
  getSegment(id: number): Promise<Segment | undefined>;
  createSegment(segment: InsertSegment): Promise<Segment>;
  updateSegment(id: number, data: Partial<Segment>): Promise<Segment | undefined>;
  deleteSegment(id: number): Promise<void>;
  
  // Send Queue
  getQueue(status?: string): Promise<SendQueue[]>;
  getQueueByCampaign(campaignId: number, status?: string, limit?: number): Promise<SendQueue[]>;
  getQueueCountByCampaign(campaignId: number, status?: string): Promise<number>;
  getQueueCountByStatus(status: string): Promise<number>;
  getQueueDepthByStatus(): Promise<Record<string, number>>;
  getQueueBySource(source: string, status?: string, limit?: number, respectSchedule?: boolean): Promise<SendQueue[]>;
  getQueueItem(id: number): Promise<SendQueue | undefined>;
  getQueueItemByContactAndCampaign(contactId: number, campaignId: number): Promise<SendQueue | undefined>;
  getPendingBrainQueueItem(contactId: number, campaignId: number): Promise<SendQueue | undefined>;
  getQueueItemByProviderMessageId(messageId: string): Promise<SendQueue | undefined>;
  createQueueItem(item: InsertSendQueue): Promise<SendQueue>;
  wasContactQueuedToday(campaignId: number, contactId: number): Promise<boolean>;
  // Batch variant of wasContactQueuedToday: returns the set of contact IDs queued
  // for this campaign within the last 24h in ONE query. Used by the send-loop /
  // scheduler hot paths to avoid an N+1 per-contact dedup round-trip (audit W2).
  getContactIdsQueuedToday(campaignId: number): Promise<Set<number>>;
  updateQueueItem(id: number, data: Partial<SendQueue>): Promise<SendQueue | undefined>;
  deleteQueueItem(id: number): Promise<void>;
  
  // Events
  getEvents(type?: string, limit?: number): Promise<Event[]>;
  createEvent(event: InsertEvent): Promise<Event>;
  
  // Suppression
  getSuppressions(): Promise<Suppression[]>;
  // Bounded-page accessor for streaming the suppression export without buffering
  // the whole table in memory (audit W2). Stable keyset order by email.
  getSuppressionsPaged(limit: number, afterEmail: string | null): Promise<Suppression[]>;
  countDomainBounces(domain: string): Promise<number>;
  getSuppression(email: string): Promise<Suppression | undefined>;
  // Batch variant of getSuppression: returns the lowercased set of suppressed
  // emails among the supplied list, in chunked IN-queries (bounded memory). Used
  // by the send-loop hot path to avoid an N+1 per-contact suppression lookup
  // across 100k+ contact campaigns (audit W2).
  getSuppressedEmails(emails: string[]): Promise<Set<string>>;
  createSuppression(suppression: InsertSuppression): Promise<Suppression>;
  /**
   * B-AUDIT-2026-05-22 atomic fix: writes a suppression row AND flips the
   * matching contact's status in a single transaction. Pre-fix, callers
   * issued these as two separate awaits and a crash between them left the
   * contact "active" while globally suppressed — confirmed at
   * email-sender.ts:309 and routes.ts:7167. Idempotent on duplicate
   * suppression (unique_violation 23505 is swallowed, contact update still
   * runs). Pass contactId when known; otherwise the email match handles
   * the lookup leg in the same tx.
   */
  suppressContact(opts: {
    contactId?: number;
    email: string;
    reason: string;
    source: string;
    brandId?: number | null;
    isGlobal?: boolean;
    /** Defaults to "bounced". Pass "unsubscribed" for unsub-driven suppressions. */
    contactStatus?: string;
  }): Promise<void>;
  deleteSuppression(email: string): Promise<void>;
  
  // Contact Brand Subscriptions (per-brand unsubscribe)
  getContactBrandSubscription(contactId: number, brandId: number): Promise<ContactBrandSubscription | undefined>;
  setContactBrandSubscription(contactId: number, brandId: number, status: "active" | "unsubscribed", reason?: string): Promise<ContactBrandSubscription>;
  isContactUnsubscribedFromBrand(contactId: number, brandId: number): Promise<boolean>;
  getContactBrandSubscriptions(contactId: number): Promise<ContactBrandSubscription[]>;
  /**
   * B-AUDIT-2026-05-22 (round 3): atomic per-brand unsubscribe.
   * Wraps the brand-subscription flip + brand-scoped suppression insert in a
   * single db.transaction(...) so a crash between writes can't leave a
   * contact half-unsubscribed (one record says "unsubscribed", the other
   * doesn't exist). Uses .onConflictDoNothing() on the suppression insert
   * (Postgres aborts the tx on duplicate-key throw otherwise — same fix
   * pattern as suppressContact).
   */
  unsubscribeContactFromBrand(opts: { contactId: number; brandId: number; email: string; source?: string }): Promise<void>;
  unsubscribeContactGlobally(opts: { contactId: number; email: string; source?: string }): Promise<void>;

  // B-PROMO 2026-05-22: Promotions Feed (per-recipient sent log with full body)
  recordPromotionSend(input: InsertPromotionSend): Promise<PromotionSend>;
  getPromotionSends(opts: {
    brandId?: number;
    campaignId?: number;
    templateId?: number;
    recipientEmail?: string;
    sinceHours?: number;
    limit?: number;
    offset?: number;
  }): Promise<{ rows: PromotionSend[]; total: number }>;
  getPromotionSend(id: number): Promise<PromotionSend | undefined>;
  
  // Domain Suppression (block entire domains)
  getDomainSuppressions(): Promise<DomainSuppression[]>;
  getDomainSuppression(domain: string): Promise<DomainSuppression | undefined>;
  createDomainSuppression(item: InsertDomainSuppression): Promise<DomainSuppression>;
  deleteDomainSuppression(domain: string): Promise<void>;
  isEmailDomainSuppressed(email: string): Promise<boolean>;
  
  // Bounce Tracking (soft bounce escalation)
  getBounceTracking(email: string): Promise<BounceTracking | undefined>;
  incrementSoftBounce(email: string, reason: string): Promise<BounceTracking>;
  resetBounceTracking(email: string): Promise<void>;
  escalateBounceToGsl(email: string): Promise<void>;
  
  // API Keys
  getApiKeys(): Promise<ApiKey[]>;
  getApiKey(id: number): Promise<ApiKey | undefined>;
  getApiKeyByKey(key: string): Promise<ApiKey | undefined>;
  createApiKey(apiKey: InsertApiKey): Promise<ApiKey>;
  deleteApiKey(id: number): Promise<void>;
  updateApiKeyLastUsed(id: number): Promise<void>;
  
  // Warmup domains
  getWarmupDomains(): Promise<SendingDomain[]>;
  
  // Routing Rules
  getRoutingRules(): Promise<RoutingRule[]>;
  getRoutingRule(id: number): Promise<RoutingRule | undefined>;
  createRoutingRule(rule: InsertRoutingRule): Promise<RoutingRule>;
  updateRoutingRule(id: number, data: Partial<RoutingRule>): Promise<RoutingRule | undefined>;
  deleteRoutingRule(id: number): Promise<void>;
  
  // IP Pools
  getIpPools(): Promise<IpPool[]>;
  getIpPool(id: number): Promise<IpPool | undefined>;
  createIpPool(pool: InsertIpPool): Promise<IpPool>;
  updateIpPool(id: number, data: Partial<IpPool>): Promise<IpPool | undefined>;
  deleteIpPool(id: number): Promise<void>;
  
  // Pool IPs (individual IPs with warmup tracking)
  getPoolIps(nodeId?: number): Promise<PoolIp[]>;
  getPoolIp(id: number): Promise<PoolIp | undefined>;
  createPoolIp(ip: InsertPoolIp): Promise<PoolIp>;
  updatePoolIp(id: number, data: Partial<PoolIp>): Promise<PoolIp | undefined>;
  deletePoolIp(id: number): Promise<void>;
  incrementPoolIpSentToday(id: number): Promise<void>;
  resetPoolIpDailyCounts(): Promise<void>;
  advancePoolIpWarmup(id: number): Promise<PoolIp | undefined>;
  
  // DMARC Mailboxes
  getDmarcMailboxes(): Promise<DmarcMailbox[]>;
  getDmarcMailbox(id: number): Promise<DmarcMailbox | undefined>;
  createDmarcMailbox(mailbox: InsertDmarcMailbox): Promise<DmarcMailbox>;
  updateDmarcMailbox(id: number, data: Partial<DmarcMailbox>): Promise<DmarcMailbox | undefined>;
  deleteDmarcMailbox(id: number): Promise<void>;
  
  // DMARC Reports
  getDmarcReports(domain?: string): Promise<DmarcReport[]>;
  getDmarcReport(id: number): Promise<DmarcReport | undefined>;
  getDmarcReportByReportId(reportId: string): Promise<DmarcReport | undefined>;
  createDmarcReport(report: InsertDmarcReport): Promise<DmarcReport>;
  
  // DMARC Source Stats
  getDmarcSourceStats(reportId?: number): Promise<DmarcSourceStat[]>;
  createDmarcSourceStat(stat: InsertDmarcSourceStat): Promise<DmarcSourceStat>;
  
  // List Contacts
  addContactToList(contactId: number, listId: number): Promise<void>;
  
  // Segment Contacts
  addContactToSegment(contactId: number, segmentId: number): Promise<void>;
  
  // Promotions
  getPromotions(brandId?: number): Promise<Promotion[]>;
  getPromotion(id: number): Promise<Promotion | undefined>;
  getPromotionByExternalId(externalId: string): Promise<Promotion | undefined>;
  createPromotion(promotion: InsertPromotion): Promise<Promotion>;
  updatePromotion(id: number, data: Partial<Promotion>): Promise<Promotion | undefined>;
  deletePromotion(id: number): Promise<void>;
  
  // Bonuses
  getBonuses(contactId?: number): Promise<Bonus[]>;
  getBonus(id: number): Promise<Bonus | undefined>;
  getBonusByExternalId(externalId: string): Promise<Bonus | undefined>;
  getBonusesByExternalUserId(externalUserId: string): Promise<Bonus[]>;
  createBonus(bonus: InsertBonus): Promise<Bonus>;
  updateBonus(id: number, data: Partial<Bonus>): Promise<Bonus | undefined>;
  deleteBonus(id: number): Promise<void>;
  
  // Cashbacks
  getCashbacks(contactId?: number): Promise<Cashback[]>;
  getCashback(id: number): Promise<Cashback | undefined>;
  getCashbackByExternalId(externalId: string): Promise<Cashback | undefined>;
  getCashbacksByExternalUserId(externalUserId: string): Promise<Cashback[]>;
  createCashback(cashback: InsertCashback): Promise<Cashback>;
  updateCashback(id: number, data: Partial<Cashback>): Promise<Cashback | undefined>;
  deleteCashback(id: number): Promise<void>;
  getSegmentContacts(segmentId: number): Promise<Contact[]>;
  
  // Contact Imports (Batch Tracking)
  getContactImports(brandId?: number): Promise<ContactImport[]>;
  getContactImport(id: number): Promise<ContactImport | undefined>;
  getContactImportByBatchId(batchId: string): Promise<ContactImport | undefined>;
  createContactImport(importData: InsertContactImport): Promise<ContactImport>;
  updateContactImport(id: number, data: Partial<ContactImport>): Promise<ContactImport | undefined>;
  
  // Suppression Checks for Import
  isEmailGloballySuppressed(email: string): Promise<boolean>;
  
  // Batch Operations for High-Performance Import
  batchCheckSuppressedEmails(emails: string[]): Promise<Set<string>>;
  batchGetContactsByEmails(emails: string[], brandId: number | null): Promise<Map<string, Contact>>;
  batchUpsertContacts(contactsData: InsertContact[], brandId: number | null): Promise<{ imported: number; updated: number; contactIds: number[] }>;
  batchAddContactsToList(contactIds: number[], listId: number): Promise<number>;
  batchAddContactsToSegment(contactIds: number[], segmentId: number): Promise<number>;
  
  // Weekly Brand Health
  getWeeklyBrandHealth(brandId?: number, limit?: number): Promise<WeeklyBrandHealth[]>;
  getWeeklyBrandHealthByWeek(brandId: number, weekStart: Date): Promise<WeeklyBrandHealth | undefined>;
  createWeeklyBrandHealth(health: InsertWeeklyBrandHealth): Promise<WeeklyBrandHealth>;
  updateWeeklyBrandHealth(id: number, data: Partial<WeeklyBrandHealth>): Promise<WeeklyBrandHealth | undefined>;
  calculateWeeklyHealth(brandId: number, weekStart: Date): Promise<InsertWeeklyBrandHealth>;
  
  // VIP Retention Alerts
  getVipRetentionAlerts(brandId?: number, status?: string): Promise<VipRetentionAlert[]>;
  createVipRetentionAlert(alert: InsertVipRetentionAlert): Promise<VipRetentionAlert>;
  updateVipRetentionAlert(id: number, data: Partial<VipRetentionAlert>): Promise<VipRetentionAlert | undefined>;
  checkVipForLargeBonusAlert(contactId: number, bonusAmount: number): Promise<VipRetentionAlert | null>;
  
  // FTD Golden Hour Sequences
  getFtdGoldenHourSequences(brandId?: number, status?: string): Promise<FtdGoldenHourSequence[]>;
  getFtdGoldenHourSequence(id: number): Promise<FtdGoldenHourSequence | undefined>;
  createFtdGoldenHourSequence(sequence: InsertFtdGoldenHourSequence): Promise<FtdGoldenHourSequence>;
  updateFtdGoldenHourSequence(id: number, data: Partial<FtdGoldenHourSequence>): Promise<FtdGoldenHourSequence | undefined>;
  enrollContactInGoldenHour(contactId: number, ftdDate: Date): Promise<FtdGoldenHourSequence>;
  
  // Escalation Lifecycle Engine
  getEscalationLifecycles(brandId?: number): Promise<EscalationLifecycle[]>;
  getActiveEscalationLifecycle(contactId: number, lifecycleType: LifecycleType): Promise<EscalationLifecycle | undefined>;
  getActiveEscalationLifecycles(lifecycleType: LifecycleType, brandId?: number): Promise<EscalationLifecycle[]>;
  createEscalationLifecycle(data: InsertEscalationLifecycle): Promise<EscalationLifecycle>;
  updateEscalationLifecycle(id: number, data: Partial<EscalationLifecycle>): Promise<EscalationLifecycle | undefined>;
  getEscalationEmails(brandId?: number, lifecycleId?: number): Promise<EscalationEmail[]>;
  createEscalationEmail(data: InsertEscalationEmail): Promise<EscalationEmail>;
  updateEscalationEmail(id: number, data: Partial<EscalationEmail>): Promise<EscalationEmail | undefined>;
  
  // Contact Lifecycle Events (Golden Path Tracking)
  getContactLifecycleEvents(brandId?: number, contactId?: number): Promise<ContactLifecycleEvent[]>;
  createContactLifecycleEvent(data: InsertContactLifecycleEvent): Promise<ContactLifecycleEvent>;
  getGoldenPathFunnel(brandId?: number): Promise<{
    registrations: number;
    ftd: number;
    secondDeposit: number;
    thirdDeposit: number;
    vip: number;
    bonusHunters: number;
    conversionRates: {
      regToFtd: number;
      ftdToSecond: number;
      secondToThird: number;
      ftdToVip: number;
    };
  }>;
  
  // Delivery Test Runs & Results
  getDeliveryTestRuns(limit?: number): Promise<DeliveryTestRun[]>;
  getDeliveryTestRun(runId: string): Promise<DeliveryTestRun | undefined>;
  createDeliveryTestRun(run: InsertDeliveryTestRun): Promise<DeliveryTestRun>;
  updateDeliveryTestRun(id: number, data: Partial<DeliveryTestRun>): Promise<DeliveryTestRun | undefined>;
  getDeliveryTestResults(runId: string): Promise<DeliveryTestResultRecord[]>;
  createDeliveryTestResult(result: InsertDeliveryTestResult): Promise<DeliveryTestResultRecord>;
  getNodeDeliveryHistory(nodeId: number, limit?: number): Promise<DeliveryTestResultRecord[]>;

  // T-OVH-10: per-IP daily inbox-placement scoring
  createNodeSeedScore(score: InsertNodeSeedScore): Promise<NodeSeedScore>;
  getOvhSeedScoreBatch(nodeIds: number[]): Promise<Map<number, {
    inbox7d: number; spam7d: number; notFound7d: number; failed7d: number; total7d: number;
    inbox30d: number; spam30d: number; notFound30d: number; failed30d: number; total30d: number;
    lastSweepAt: Date | null;
  }>>;

  resetStaleProcessingItems(cutoff: Date): Promise<number>;
  claimQueueItems(source: string, limit: number, respectSchedule?: boolean): Promise<SendQueue[]>;

  getSystemSetting(key: string): Promise<unknown | null>;
  setSystemSetting(key: string, value: unknown): Promise<void>;

  saveIspThrottleStates(states: Array<{ nodeIsp: string; hourlyCount: number; dailyCount: number; hourlyResetAt: number; dailyResetAt: number; lastSendAt: number; throttleEvents: number; backoffUntil: number; consecutiveThrottles: number }>): Promise<void>;
  loadIspThrottleStates(): Promise<IspThrottleState[]>;

  purgeContactData(contactId: number): Promise<{ eventsDeleted: number; queueDeleted: number; subscriptionsDeleted: number; contactDeleted: boolean }>;
}

export class DatabaseStorage implements IStorage {
  // Dashboard
  // ──────────────────────────────────────────────────────────────────────────
  // 30-second in-memory cache. The dashboard polls aggressively; serving the
  // same answer to multiple operators in a 30s window saves 14 COUNT(*) scans.
  // Keyed on the normalized options. Stale cache also serves as a graceful-
  // degradation fallback when the DB times out (`servedFromStaleCache: true`).
  // ──────────────────────────────────────────────────────────────────────────
  private dashboardCache: Map<string, { at: number; value: any }> = new Map();
  private readonly DASHBOARD_CACHE_TTL_MS = 30_000;
  private readonly DASHBOARD_STALE_CACHE_MAX_AGE_MS = 5 * 60_000;

  async getDashboardStats(options?: {startDate?: Date; endDate?: Date; brandId?: number}): Promise<DashboardStats & {trends: {deliveryTrend: number; openTrend: number; bounceTrend: number; sentTrend: number}}> {
    // Cache key normalized to ISO + brandId so equivalent requests collapse.
    const cacheKey = JSON.stringify({
      s: options?.startDate?.toISOString() ?? null,
      e: options?.endDate?.toISOString() ?? null,
      b: options?.brandId ?? null,
    });
    const cached = this.dashboardCache.get(cacheKey);
    if (cached && Date.now() - cached.at < this.DASHBOARD_CACHE_TTL_MS) {
      return cached.value;
    }
    const now = new Date();
    const endDate = options?.endDate || now;
    
    // Default to last 7 days if no start date provided
    const startDate = options?.startDate || (() => {
      const d = new Date(now);
      d.setDate(d.getDate() - 7);
      d.setHours(0, 0, 0, 0);
      return d;
    })();
    
    // Calculate period length for trend comparison
    const periodLength = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)));
    const previousPeriodStart = new Date(startDate);
    previousPeriodStart.setDate(previousPeriodStart.getDate() - periodLength);
    
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    // Build brand filter conditions if brandId is specified
    // send_queue doesn't have a direct brand_id column — filter through campaign_id -> campaigns.brand_id
    const brandFilter = options?.brandId 
      ? sql`${sendQueue.campaignId} IN (SELECT id FROM campaigns WHERE brand_id = ${options.brandId})` 
      : undefined;
    const eventBrandFilter = options?.brandId 
      ? sql`${events.campaignId} IN (SELECT id FROM campaigns WHERE brand_id = ${options.brandId})` 
      : undefined;
    
    // Current period stats from send_queue (more reliable for sent counts)
    // T-B6 fix: include both 'sent' and 'delivered' in the denominator —
    // webhooks canonicalize sent→delivered, so a 'sent'-only filter under-
    // counts by ~99.8% (this is what made openRate=2332%).
    const currentPeriodConditions = [
      inArray(sendQueue.status, ["sent", "delivered"]),
      gte(sendQueue.sentAt, startDate),
      lte(sendQueue.sentAt, endDate),
    ];
    if (brandFilter) currentPeriodConditions.push(brandFilter);
    
    const previousPeriodConditions = [
      inArray(sendQueue.status, ["sent", "delivered"]),
      gte(sendQueue.sentAt, previousPeriodStart),
      lt(sendQueue.sentAt, startDate),
    ];
    if (brandFilter) previousPeriodConditions.push(brandFilter);

    // P4 fix (delivery-rate denominator): transport FAILURES must be counted in
    // the delivery-rate denominator, else a flood of failed_transport rows is
    // invisible and deliveryRate pins at ~100% during a real dispatch meltdown.
    // ONLY failure_class='failed_transport' counts — suppressed / policy_blocked
    // / capacity_expired are pre-send decisions, not transport attempts (matches
    // the SLO-denominator rule in docs/operations.md § Failure taxonomy). Failed
    // rows have no sent_at, so window them by created_at; the slight skew vs the
    // sent_at cohort is immaterial at report granularity.
    const failedTransportCurrentConditions = [
      eq(sendQueue.status, "failed"),
      eq(sendQueue.failureClass, "failed_transport"),
      gte(sendQueue.createdAt, startDate),
      lte(sendQueue.createdAt, endDate),
    ];
    if (brandFilter) failedTransportCurrentConditions.push(brandFilter);
    const failedTransportPreviousConditions = [
      eq(sendQueue.status, "failed"),
      eq(sendQueue.failureClass, "failed_transport"),
      gte(sendQueue.createdAt, previousPeriodStart),
      lt(sendQueue.createdAt, startDate),
    ];
    if (brandFilter) failedTransportPreviousConditions.push(brandFilter);
    
    // Event conditions for current period
    const notBotCondition = sql`((${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true') AND (${events.meta}->>'openSource' IS NULL OR (${events.meta}->>'openSource')::text != 'machine'))`;

    const currentEventConditions = (eventType: string, excludeBots = false) => {
      const conditions: any[] = [
        eq(events.eventType, eventType),
        gte(events.timestamp, startDate),
        lte(events.timestamp, endDate),
      ];
      if (excludeBots) conditions.push(notBotCondition as any);
      if (eventBrandFilter) conditions.push(eventBrandFilter);
      return and(...conditions);
    };
    
    const previousEventConditions = (eventType: string, excludeBots = false) => {
      const conditions: any[] = [
        eq(events.eventType, eventType),
        gte(events.timestamp, previousPeriodStart),
        lt(events.timestamp, startDate),
      ];
      if (excludeBots) conditions.push(notBotCondition as any);
      if (eventBrandFilter) conditions.push(eventBrandFilter);
      return and(...conditions);
    };
    
    // Today conditions (T-B6: include delivered)
    const todayConditions = [inArray(sendQueue.status, ["sent", "delivered"]), gte(sendQueue.sentAt, today)];
    if (brandFilter) todayConditions.push(brandFilter);
    
    // Partial-degradation: run all 14 COUNT(*)s with allSettled so a single
    // failed query (timeout, statement_timeout fired, transient pool issue)
    // doesn't sink the whole dashboard. Failed buckets fall back to the last
    // known value from stale cache (if available) or 0, and the response
    // carries `degraded:true` + a list of failed bucket names.
    const queryNames = [
      "sentTodayResult", "sentCurrentResult", "sentPreviousResult",
      "openCurrentResult", "openPreviousResult", "clickCurrentResult",
      "bounceCurrentResult", "bouncePreviousResult", "complaintResult",
      "activeCampaignsResult", "activeNodesResult", "warmingDomainsResult",
      "queuedResult", "suppressedResult",
      "failedTransportCurrentResult", "failedTransportPreviousResult",
    ] as const;
    // T-B6 + T-H4 fix: cohort-anchored event metrics.
    //
    // Old buggy approach counted events.timestamp in the window — but an
    // event recorded today for an email sent 5 days ago inflates today's
    // numerator without inflating today's denominator → openRate>100%.
    //
    // Correct approach: anchor on the SEND cohort. For emails sent in the
    // window, count DISTINCT send_queue rows that have at least one event
    // of the given type (any time). This guarantees rate <= 100% by
    // construction.
    //
    // brandId scoping is preserved via the campaign filter on sq.
    const brandSqlScope = options?.brandId
      ? sql`AND sq.campaign_id IN (SELECT id FROM campaigns WHERE brand_id = ${options.brandId})`
      : sql``;
    const cohortRateSql = (eventType: string, windowStart: Date, windowEnd: Date, excludeBots = false) => {
      const botFilter = excludeBots
        ? sql`AND ((e.meta->>'isBot' IS NULL OR (e.meta->>'isBot')::text != 'true') AND (e.meta->>'openSource' IS NULL OR (e.meta->>'openSource')::text != 'machine'))`
        : sql``;
      return db.execute<{ count: string }>(sql`
        SELECT COUNT(DISTINCT sq.id)::int AS count
        FROM send_queue sq
        WHERE sq.status IN ('sent','delivered')
          AND sq.sent_at >= ${windowStart}
          AND sq.sent_at <  ${windowEnd}
          ${brandSqlScope}
          AND EXISTS (
            SELECT 1 FROM events e
            WHERE e.send_queue_id = sq.id
              AND e.event_type = ${eventType}
              ${botFilter}
          )
      `);
    };

    const settled = await Promise.allSettled([
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...todayConditions)),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...currentPeriodConditions)),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...previousPeriodConditions)),
      cohortRateSql("opened", startDate, endDate, true),
      cohortRateSql("opened", previousPeriodStart, startDate, true),
      // Audit W4 (bot-filter consistency): clicks MUST exclude bots wherever
      // opens do. Link-prefetch / security-scanner bots fire 'clicked' just like
      // they fire 'opened'; filtering opens but not clicks inflated clickRate and
      // made click>open ratios impossible to interpret. Was excludeBots=false.
      cohortRateSql("clicked", startDate, endDate, true),
      cohortRateSql("bounced", startDate, endDate, false),
      cohortRateSql("bounced", previousPeriodStart, startDate, false),
      cohortRateSql("complained", startDate, endDate, false),
      db.select({ count: sql<number>`count(*)` }).from(campaigns).where(eq(campaigns.status, "sending")),
      db.select({ count: sql<number>`count(*)` }).from(nodes).where(eq(nodes.status, "active")),
      db.select({ count: sql<number>`count(*)` }).from(sendingDomains).where(eq(sendingDomains.warmupStatus, "warming")),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(eq(sendQueue.status, "queued")),
      db.select({ count: sql<number>`count(*)` }).from(suppression),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...failedTransportCurrentConditions)),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...failedTransportPreviousConditions)),
    ]);

    // Compute failure ledger UP FRONT (was being populated lazily inside
    // pickCount, which made the all-failed branch dead).
    const failedBuckets: string[] = [];
    settled.forEach((r, idx) => {
      if (r.status === "rejected") {
        failedBuckets.push(queryNames[idx]);
        console.warn(`[dashboard] bucket '${queryNames[idx]}' failed:`, r.reason instanceof Error ? r.reason.message : String(r.reason));
      }
    });
    const stale = this.dashboardCache.get(cacheKey);
    const staleAvailable = !!stale && (Date.now() - stale.at) < this.DASHBOARD_STALE_CACHE_MAX_AGE_MS;

    // If EVERY query failed AND we have stale cache, prefer to return the
    // entire stale snapshot rather than a useless zero-everything dashboard.
    if (failedBuckets.length === settled.length) {
      if (staleAvailable) {
        console.warn(`[dashboard] All ${settled.length} buckets failed — serving full stale snapshot (age=${Math.round((Date.now() - stale!.at) / 1000)}s)`);
        return { ...stale!.value, degraded: true, servedFromStaleCache: true, failedBuckets } as any;
      }
      // Total failure with no stale fallback → propagate so route returns 503.
      const firstReason = (settled.find(s => s.status === "rejected") as PromiseRejectedResult | undefined)?.reason;
      throw firstReason instanceof Error ? firstReason : new Error(String(firstReason));
    }

    const pickCount = (idx: number, staleField?: keyof DashboardStats): number => {
      const r = settled[idx];
      if (r.status === "fulfilled") {
        // db.execute returns {rows: [...]}, db.select returns array directly.
        const v: any = r.value;
        const row = Array.isArray(v) ? v[0] : v?.rows?.[0];
        return Number(row?.count) || 0;
      }
      // Fall back to stale value if any. For trend-base buckets we can't
      // recover via stale field name (those aren't in the cached shape) so
      // they default to 0 — caller treats trends as 0% in that case.
      if (staleAvailable && staleField && stale!.value && stale!.value[staleField] != null) {
        return Number(stale!.value[staleField]) || 0;
      }
      return 0;
    };

    const sentTodayResult: any[] = settled[0].status === "fulfilled" ? (settled[0].value as any[]) : [];
    const activeCampaignsResult: any[] = settled[9].status === "fulfilled" ? (settled[9].value as any[]) : [];
    const activeNodesResult: any[] = settled[10].status === "fulfilled" ? (settled[10].value as any[]) : [];
    const warmingDomainsResult: any[] = settled[11].status === "fulfilled" ? (settled[11].value as any[]) : [];
    const queuedResult: any[] = settled[12].status === "fulfilled" ? (settled[12].value as any[]) : [];
    const suppressedResult: any[] = settled[13].status === "fulfilled" ? (settled[13].value as any[]) : [];

    const sentCurrent = pickCount(1, "emailsSentThisWeek");
    const sentPrevious = pickCount(2);
    const openCurrent = pickCount(3);
    const openPrevious = pickCount(4);
    const clickCurrent = pickCount(5);
    const bounceCurrent = pickCount(6);
    const bouncePrevious = pickCount(7);
    const complaints = pickCount(8);
    const failedTransportCurrent = pickCount(14);
    const failedTransportPrevious = pickCount(15);
    
    // Calculate rates. Engagement rates (open/click/bounce/complaint) stay over
    // the delivered/sent cohort. Delivery rate is the ONLY rate whose denominator
    // includes transport failures (see failed_transport note above), so a real
    // dispatch meltdown moves the number instead of hiding at ~100%.
    const deliveredCurrent = Math.max(0, sentCurrent - bounceCurrent);
    const deliveredPrevious = Math.max(0, sentPrevious - bouncePrevious);
    const transportAttemptsCurrent = sentCurrent + failedTransportCurrent;
    const transportAttemptsPrevious = sentPrevious + failedTransportPrevious;
    
    // Belt-and-suspenders: clamp rates to [0,100] so any future cohort-anchor
    // bug can't surface as a 2332% open rate to operators. Logged when clamped.
    const clamp = (v: number, name: string): number => {
      if (v > 100) {
        console.warn(`[dashboard] rate '${name}' clamped from ${v} to 100 — investigate cohort math`);
        return 100;
      }
      return v < 0 ? 0 : v;
    };
    const deliveryRate = transportAttemptsCurrent > 0 ? clamp(Math.round((deliveredCurrent / transportAttemptsCurrent) * 1000) / 10, "deliveryRate") : 0;
    const openRate = sentCurrent > 0 ? clamp(Math.round((openCurrent / sentCurrent) * 1000) / 10, "openRate") : 0;
    const clickRate = sentCurrent > 0 ? clamp(Math.round((clickCurrent / sentCurrent) * 1000) / 10, "clickRate") : 0;
    const bounceRate = sentCurrent > 0 ? clamp(Math.round((bounceCurrent / sentCurrent) * 1000) / 10, "bounceRate") : 0;
    const complaintRate = sentCurrent > 0 ? clamp(Math.round((complaints / sentCurrent) * 10000) / 100, "complaintRate") : 0;
    
    // Previous period rates for trend calculation
    const prevDeliveryRate = transportAttemptsPrevious > 0 ? Math.round((deliveredPrevious / transportAttemptsPrevious) * 1000) / 10 : 0;
    const prevOpenRate = sentPrevious > 0 ? Math.round((openPrevious / sentPrevious) * 1000) / 10 : 0;
    const prevBounceRate = sentPrevious > 0 ? Math.round((bouncePrevious / sentPrevious) * 1000) / 10 : 0;
    
    // Calculate trend values
    // For rates (delivery, open, bounce): show point difference (e.g., +1.5 means rate went from 10% to 11.5%)
    // For sent count: show percent change (e.g., +50 means 50% more emails sent vs previous period)
    const deliveryTrend = Math.round((deliveryRate - prevDeliveryRate) * 10) / 10;
    const openTrend = Math.round((openRate - prevOpenRate) * 10) / 10;
    const bounceTrend = Math.round((bounceRate - prevBounceRate) * 10) / 10;
    const sentTrend = sentPrevious > 0 
      ? Math.round(((sentCurrent - sentPrevious) / sentPrevious) * 1000) / 10 
      : (sentCurrent > 0 ? 100 : 0); // 100% increase if we have data now but didn't before
    
    const result = {
      emailsSentToday: Number(sentTodayResult[0]?.count) || (failedBuckets.includes("sentTodayResult") && staleAvailable ? Number(stale!.value.emailsSentToday) || 0 : 0),
      emailsSentThisWeek: sentCurrent,
      deliveryRate,
      openRate,
      clickRate,
      bounceRate,
      complaintRate,
      activeCampaigns: Number(activeCampaignsResult[0]?.count) || (failedBuckets.includes("activeCampaignsResult") && staleAvailable ? Number(stale!.value.activeCampaigns) || 0 : 0),
      activeNodes: Number(activeNodesResult[0]?.count) || (failedBuckets.includes("activeNodesResult") && staleAvailable ? Number(stale!.value.activeNodes) || 0 : 0),
      warmingDomains: Number(warmingDomainsResult[0]?.count) || (failedBuckets.includes("warmingDomainsResult") && staleAvailable ? Number(stale!.value.warmingDomains) || 0 : 0),
      queuedEmails: Number(queuedResult[0]?.count) || (failedBuckets.includes("queuedResult") && staleAvailable ? Number(stale!.value.queuedEmails) || 0 : 0),
      suppressedContacts: Number(suppressedResult[0]?.count) || (failedBuckets.includes("suppressedResult") && staleAvailable ? Number(stale!.value.suppressedContacts) || 0 : 0),
      trends: {
        deliveryTrend,
        openTrend,
        bounceTrend,
        sentTrend,
      },
      ...(failedBuckets.length > 0 ? { degraded: true, failedBuckets } : {}),
    } as DashboardStats & { trends: { deliveryTrend: number; openTrend: number; bounceTrend: number; sentTrend: number } };

    // Cache fresh result. We cache even degraded responses so subsequent
    // requests in the same 30s window don't re-attempt failed queries —
    // but we cap stale-serve age at 5min so persistent failures eventually
    // surface as 503.
    this.dashboardCache.set(cacheKey, { at: Date.now(), value: result });
    return result;
  }
  
  async getDashboardTrends(): Promise<DashboardTrendData[]> {
    // Single bucketed query — replaces 21 sequential queries. All series are
    // anchored to send_queue.sent_at (when we actually sent) so a delivery
    // webhook arriving the next morning is still credited to the send day.
    // count(distinct sq.id) collapses duplicate webhook fires from the 3
    // event-writers (multi-node, brain-worker, email-sender) plus provider
    // webhooks. LEFT JOIN preserves "sent but not delivered yet" rows.
    //
    // Perf note: this benefits enormously from an index on
    //   events(send_queue_id) WHERE send_queue_id IS NOT NULL
    // Until that index exists in prod, expect a single hash-join scan of
    // events per dashboard load (~1–3s on the current ~2M-row table).
    const start = new Date();
    start.setDate(start.getDate() - 6);
    start.setHours(0, 0, 0, 0);

    const end = new Date();
    end.setDate(end.getDate() + 1);
    end.setHours(0, 0, 0, 0);

    const rows = await db.execute<{ day: Date; sent: string; delivered: string; opened: string }>(sql`
      SELECT
        date_trunc('day', sq.sent_at)::timestamp AS day,
        count(*) FILTER (WHERE sq.status IN ('sent','delivered')) AS sent,
        count(DISTINCT sq.id) FILTER (WHERE e.event_type = 'delivered') AS delivered,
        count(DISTINCT sq.id) FILTER (
          WHERE e.event_type = 'opened'
            AND (e.meta->>'isBot' IS NULL OR (e.meta->>'isBot')::text != 'true')
            AND (e.meta->>'openSource' IS NULL OR (e.meta->>'openSource')::text != 'machine')
        ) AS opened
      FROM send_queue sq
      LEFT JOIN events e
        ON e.send_queue_id = sq.id
       AND e.event_type IN ('delivered','opened')
      WHERE sq.sent_at >= ${start}
        AND sq.sent_at <  ${end}
      GROUP BY 1
    `);

    const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const byDay = new Map<string, { sent: number; delivered: number; opened: number }>();
    const r: any = (rows as any).rows ?? rows;
    for (const row of r) {
      const d = new Date(row.day);
      const key = d.toISOString().slice(0, 10);
      byDay.set(key, {
        sent: Number(row.sent) || 0,
        delivered: Number(row.delivered) || 0,
        opened: Number(row.opened) || 0,
      });
    }

    const trends: DashboardTrendData[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      d.setHours(0, 0, 0, 0);
      const key = d.toISOString().slice(0, 10);
      const bucket = byDay.get(key) || { sent: 0, delivered: 0, opened: 0 };
      trends.push({
        date: dayLabels[d.getDay()],
        sent: bucket.sent,
        delivered: bucket.delivered,
        opened: bucket.opened,
      });
    }

    return trends;
  }
  
  // Analytics
  async getAnalyticsOverview(startDate: Date, brandId?: number): Promise<AnalyticsOverview> {
    const now = new Date();
    const hoursElapsed = (now.getTime() - startDate.getTime()) / (1000 * 60 * 60);
    
    const baseCondition = gte(events.timestamp, startDate);
    const brandCondition = brandId 
      ? and(baseCondition, eq(events.campaignId, brandId))
      : baseCondition;
    const notBotFilter = sql`((${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true') AND (${events.meta}->>'openSource' IS NULL OR (${events.meta}->>'openSource')::text != 'machine'))`;
    
    // Dedup by send_queue_id to neutralize duplicate webhook fires from the
    // 3 writers (multi-node-processor, brain-queue-worker, email-sender) +
    // provider webhooks. Without DISTINCT, `delivered` inflates ~1.45x and
    // deliveryRate can exceed 100%. `sent` is also dedup'd as belt-and-
    // suspenders even though it's currently single-writer.
    const distinctQueueCount = (eventType: string, extra?: any) =>
      db.select({ count: sql<number>`count(distinct coalesce(${events.sendQueueId}::text, ${events.id}::text))` })
        .from(events)
        .where(and(eq(events.eventType, eventType), brandCondition, ...(extra ? [extra] : [])));

    const [
      sentResult,
      deliveredResult,
      openedResult,
      clickedResult,
      bouncedResult,
      complainedResult,
      unsubscribedResult,
      failedTransportResult,
    ] = await Promise.all([
      distinctQueueCount("sent"),
      distinctQueueCount("delivered"),
      distinctQueueCount("opened", notBotFilter),
      // Audit W4 (bot-filter consistency): clicks bot-filtered like opens — see
      // the matching note in getDashboardStats.cohortRateSql.
      distinctQueueCount("clicked", notBotFilter),
      distinctQueueCount("bounced"),
      distinctQueueCount("complained"),
      distinctQueueCount("unsubscribed"),
      // Audit W4 (delivery-rate denominator consistency): mirror getDashboardStats
      // — the delivery-rate denominator must include failed_transport attempts, or
      // a transport meltdown stays invisible at ~100%. ONLY failure_class=
      // 'failed_transport' counts (suppressed/policy_blocked/capacity_expired are
      // pre-send decisions, not transport attempts). Failed rows have no sent_at,
      // so window by created_at.
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(
        eq(sendQueue.status, "failed"),
        eq(sendQueue.failureClass, "failed_transport"),
        gte(sendQueue.createdAt, startDate),
        ...(brandId ? [sql`${sendQueue.campaignId} IN (SELECT id FROM campaigns WHERE brand_id = ${brandId})`] : []),
      )),
    ]);
    
    const sent = Number(sentResult[0]?.count) || 0;
    const delivered = Number(deliveredResult[0]?.count) || 0;
    const opened = Number(openedResult[0]?.count) || 0;
    const clicked = Number(clickedResult[0]?.count) || 0;
    const bounced = Number(bouncedResult[0]?.count) || 0;
    const complained = Number(complainedResult[0]?.count) || 0;
    const unsubscribed = Number(unsubscribedResult[0]?.count) || 0;
    const failedTransport = Number(failedTransportResult[0]?.count) || 0;
    const transportAttempts = sent + failedTransport;
    
    return {
      sent,
      delivered,
      opened,
      clicked,
      bounced,
      complained,
      unsubscribed,
      // Cap deliveryRate at 100% — even after dedup, leftover skew (e.g. a
      // delivered webhook for a send whose 'sent' event was lost) can push the
      // ratio over 1.0. Showing 142% delivery to a stakeholder is worse than
      // clamping. openRate likewise capped. Denominator includes failed_transport
      // (transportAttempts) to match the dashboard.
      deliveryRate: transportAttempts > 0 ? Math.min((delivered / transportAttempts) * 100, 100) : 0,
      openRate: delivered > 0 ? Math.min((opened / delivered) * 100, 100) : 0,
      clickRate: opened > 0 ? (clicked / opened) * 100 : 0,
      bounceRate: sent > 0 ? (bounced / sent) * 100 : 0,
      complaintRate: delivered > 0 ? (complained / delivered) * 100 : 0,
      throughputPerHour: hoursElapsed > 0 ? Math.round(sent / hoursElapsed) : 0,
    };
  }
  
  async getDomainHealthScores(): Promise<DomainHealthScore[]> {
    const allDomains = await db.select().from(sendingDomains);
    const healthScores: DomainHealthScore[] = [];
    
    for (const domain of allDomains) {
      // Get event counts for this domain
      const [sentResult, deliveredResult, bouncedResult, complainedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.sendingDomainId, domain.id), eq(events.eventType, "sent"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.sendingDomainId, domain.id), eq(events.eventType, "delivered"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.sendingDomainId, domain.id), eq(events.eventType, "bounced"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.sendingDomainId, domain.id), eq(events.eventType, "complained"))),
      ]);
      
      const sent = Number(sentResult[0]?.count) || 0;
      const delivered = Number(deliveredResult[0]?.count) || 0;
      const bounced = Number(bouncedResult[0]?.count) || 0;
      const complained = Number(complainedResult[0]?.count) || 0;
      
      const deliveryRate = sent > 0 ? (delivered / sent) * 100 : 100;
      const bounceRate = sent > 0 ? (bounced / sent) * 100 : 0;
      const complaintRate = delivered > 0 ? (complained / delivered) * 100 : 0;
      
      // Calculate health score (0-100)
      let healthScore = 100;
      
      // DNS checks (accept both 'valid' and 'verified' as passing)
      const dnsPass = ['valid', 'verified'];
      if (!dnsPass.includes(domain.spfStatus || '')) healthScore -= 15;
      if (!dnsPass.includes(domain.dkimStatus || '')) healthScore -= 15;
      if (!dnsPass.includes(domain.dmarcStatus || '')) healthScore -= 10;
      
      // Performance penalties
      if (bounceRate > 5) healthScore -= Math.min(20, bounceRate * 2);
      if (complaintRate > 0.1) healthScore -= Math.min(30, complaintRate * 100);
      if (deliveryRate < 95) healthScore -= (95 - deliveryRate);
      
      // Warmup bonus/penalty
      if (domain.warmupStatus === 'warming') healthScore = Math.max(50, healthScore);
      if (domain.warmupStatus === 'paused') healthScore -= 10;
      
      healthScores.push({
        id: domain.id,
        domain: domain.domain,
        healthScore: Math.max(0, Math.min(100, Math.round(healthScore))),
        spfStatus: domain.spfStatus || 'unknown',
        dkimStatus: domain.dkimStatus || 'unknown',
        dmarcStatus: domain.dmarcStatus || 'unknown',
        warmupStatus: domain.warmupStatus || 'not_started',
        warmupDay: domain.warmupDay || 0,
        sentToday: domain.sentToday || 0,
        dailyLimit: domain.hardDailyLimit || domain.softDailyLimit || 0,
        deliveryRate: Math.round(deliveryRate * 10) / 10,
        bounceRate: Math.round(bounceRate * 100) / 100,
        complaintRate: Math.round(complaintRate * 1000) / 1000,
        // No DNS-check timestamp column exists on sending_domains yet —
        // returning null is honest until a true `last_dns_check_at`
        // column is added (TODO: track in a follow-up migration).
        lastChecked: null,
      });
    }
    
    return healthScores.sort((a, b) => b.healthScore - a.healthScore);
  }
  
  async getEngagementTimeline(startDate: Date, intervalMinutes: number, brandId?: number): Promise<EngagementDataPoint[]> {
    const now = new Date();
    const dataPoints: EngagementDataPoint[] = [];
    
    let currentTime = new Date(startDate);
    while (currentTime < now) {
      const nextTime = new Date(currentTime.getTime() + intervalMinutes * 60 * 1000);
      
      const baseCondition = and(
        gte(events.timestamp, currentTime),
        lt(events.timestamp, nextTime)
      );
      const notBotTimeline = sql`((${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true') AND (${events.meta}->>'openSource' IS NULL OR (${events.meta}->>'openSource')::text != 'machine'))`;
      
      const [sentResult, deliveredResult, openedResult, clickedResult, bouncedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "sent"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "delivered"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "opened"), baseCondition, notBotTimeline as any)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "clicked"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "bounced"), baseCondition)),
      ]);
      
      dataPoints.push({
        timestamp: currentTime.toISOString(),
        sent: Number(sentResult[0]?.count) || 0,
        delivered: Number(deliveredResult[0]?.count) || 0,
        opened: Number(openedResult[0]?.count) || 0,
        clicked: Number(clickedResult[0]?.count) || 0,
        bounced: Number(bouncedResult[0]?.count) || 0,
      });
      
      currentTime = nextTime;
    }
    
    return dataPoints;
  }
  
  async getProviderPerformance(startDate: Date): Promise<ProviderMetric[]> {
    const providers = ['smtp', 'ses', 'mailgun', 'sendgrid'];
    const metrics: ProviderMetric[] = [];
    
    for (const provider of providers) {
      const baseCondition = and(
        eq(events.provider, provider),
        gte(events.timestamp, startDate)
      );
      const notBotProv = sql`((${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true') AND (${events.meta}->>'openSource' IS NULL OR (${events.meta}->>'openSource')::text != 'machine'))`;
      
      const [sentResult, deliveredResult, openedResult, clickedResult, bouncedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "sent"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "delivered"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "opened"), baseCondition, notBotProv as any)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "clicked"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "bounced"), baseCondition)),
      ]);
      
      const sent = Number(sentResult[0]?.count) || 0;
      const delivered = Number(deliveredResult[0]?.count) || 0;
      const opened = Number(openedResult[0]?.count) || 0;
      const clicked = Number(clickedResult[0]?.count) || 0;
      const bounced = Number(bouncedResult[0]?.count) || 0;
      
      if (sent > 0) {
        metrics.push({
          provider,
          sent,
          delivered,
          opened,
          clicked,
          bounced,
          deliveryRate: Math.round((delivered / sent) * 1000) / 10,
          openRate: delivered > 0 ? Math.round((opened / delivered) * 1000) / 10 : 0,
          clickRate: opened > 0 ? Math.round((clicked / opened) * 1000) / 10 : 0,
          avgResponseTime: 0,
        });
      }
    }
    
    return metrics.sort((a, b) => b.sent - a.sent);
  }
  
  async getCampaignPerformance(limit: number): Promise<CampaignMetric[]> {
    const allCampaigns = await db.select().from(campaigns)
      .orderBy(desc(campaigns.createdAt))
      .limit(limit);
    
    const metrics: CampaignMetric[] = [];
    
    const notBotCamp = sql`((${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true') AND (${events.meta}->>'openSource' IS NULL OR (${events.meta}->>'openSource')::text != 'machine'))`;
    for (const campaign of allCampaigns) {
      const [sentResult, deliveredResult, openedResult, clickedResult, bouncedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "sent"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "delivered"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "opened"), notBotCamp as any)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "clicked"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "bounced"))),
      ]);
      
      const sent = Number(sentResult[0]?.count) || 0;
      const delivered = Number(deliveredResult[0]?.count) || 0;
      const opened = Number(openedResult[0]?.count) || 0;
      const clicked = Number(clickedResult[0]?.count) || 0;
      const bounced = Number(bouncedResult[0]?.count) || 0;
      
      metrics.push({
        id: campaign.id,
        name: campaign.name,
        status: campaign.status,
        sent,
        delivered,
        opened,
        clicked,
        bounced,
        openRate: sent > 0 ? Math.round((opened / sent) * 1000) / 10 : 0,
        clickRate: sent > 0 ? Math.round((clicked / sent) * 1000) / 10 : 0,
        deliveryRate: sent > 0 ? Math.round((delivered / sent) * 1000) / 10 : 0,
      });
    }
    
    return metrics;
  }
  
  // Brands
  async getBrands(): Promise<Brand[]> {
    return db.select().from(brands).orderBy(desc(brands.createdAt));
  }
  
  async getBrand(id: number): Promise<Brand | undefined> {
    const [brand] = await db.select().from(brands).where(eq(brands.id, id));
    return brand;
  }
  
  async createBrand(brand: InsertBrand): Promise<Brand> {
    const [created] = await db.insert(brands).values(brand).returning();
    return created;
  }
  
  async updateBrand(id: number, data: Partial<Brand>): Promise<Brand | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Brand>;
    const [updated] = await db.update(brands).set(updateData).where(eq(brands.id, id)).returning();
    return updated;
  }
  
  async deleteBrand(id: number): Promise<void> {
    await db.delete(brands).where(eq(brands.id, id));
  }
  
  async getBrandAnalytics(): Promise<BrandAnalytics[]> {
    const result = await db.execute(sql`
      SELECT
        COALESCE(b.id, 0) as brand_id,
        COALESCE(b.name, 'Unassigned') as brand_name,
        COUNT(c.id)::int as total_users,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'Lead')::int as leads,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'Depositor')::int as depositors,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'VIP')::int as vips,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'BonusHunter')::int as bonus_hunters,
        COUNT(c.id) FILTER (WHERE COALESCE(c.lead_score, 0) < 10)::int as inactive_users,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'VIP' AND (c.last_interaction_at IS NULL OR c.last_interaction_at < NOW() - INTERVAL '7 days'))::int as at_risk_vips,
        COALESCE(SUM(CAST(COALESCE(c.total_deposited, '0') AS NUMERIC)), 0) as total_revenue,
        COALESCE(SUM(CAST(COALESCE(c.total_bonuses, '0') AS NUMERIC)), 0) as total_bonuses,
        COALESCE(SUM(CAST(COALESCE(c.total_cashback, '0') AS NUMERIC)), 0) as total_cashback
      FROM brands b
      LEFT JOIN contacts c ON c.brand_id = b.id
      GROUP BY b.id, b.name

      UNION ALL

      SELECT
        0 as brand_id,
        'Unassigned' as brand_name,
        COUNT(c.id)::int as total_users,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'Lead')::int as leads,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'Depositor')::int as depositors,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'VIP')::int as vips,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'BonusHunter')::int as bonus_hunters,
        COUNT(c.id) FILTER (WHERE COALESCE(c.lead_score, 0) < 10)::int as inactive_users,
        COUNT(c.id) FILTER (WHERE c.financial_segment = 'VIP' AND (c.last_interaction_at IS NULL OR c.last_interaction_at < NOW() - INTERVAL '7 days'))::int as at_risk_vips,
        COALESCE(SUM(CAST(COALESCE(c.total_deposited, '0') AS NUMERIC)), 0) as total_revenue,
        COALESCE(SUM(CAST(COALESCE(c.total_bonuses, '0') AS NUMERIC)), 0) as total_bonuses,
        COALESCE(SUM(CAST(COALESCE(c.total_cashback, '0') AS NUMERIC)), 0) as total_cashback
      FROM contacts c
      WHERE c.brand_id IS NULL

      ORDER BY brand_id ASC
    `);

    const rows = (result as any).rows || [];
    const analytics: BrandAnalytics[] = [];

    for (const r of rows) {
      const totalUsers = r.total_users || 0;
      const depositors = r.depositors || 0;
      const vips = r.vips || 0;
      const totalRevenue = parseFloat(r.total_revenue) || 0;
      const totalBonuses = parseFloat(r.total_bonuses) || 0;
      const totalCashback = parseFloat(r.total_cashback) || 0;
      const ngr = totalRevenue - totalBonuses - totalCashback;
      const revenuePerUser = totalUsers > 0 ? totalRevenue / totalUsers : 0;
      const ngrPerUser = totalUsers > 0 ? ngr / totalUsers : 0;
      const conversionRate = totalUsers > 0 ? ((depositors + vips) / totalUsers) * 100 : 0;

      const entry = {
        brandId: r.brand_id,
        brandName: r.brand_name,
        totalUsers,
        leads: r.leads || 0,
        depositors,
        vips,
        bonusHunters: r.bonus_hunters || 0,
        inactiveUsers: r.inactive_users || 0,
        atRiskVips: r.at_risk_vips || 0,
        totalRevenue: totalRevenue.toFixed(2),
        totalBonuses: totalBonuses.toFixed(2),
        totalCashback: totalCashback.toFixed(2),
        netGamingRevenue: ngr.toFixed(2),
        revenuePerUser: revenuePerUser.toFixed(2),
        ngrPerUser: ngrPerUser.toFixed(2),
        conversionRate: conversionRate.toFixed(2),
      };

      if (r.brand_id === 0) {
        analytics.unshift(entry);
      } else {
        analytics.push(entry);
      }
    }

    return analytics;
  }
  
  async getAtRiskContacts(brandId?: number): Promise<{ atRiskVips: Contact[]; inactiveContacts: Contact[]; lowConversionBrands: BrandAnalytics[] }> {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const brandConditions = brandId !== undefined
      ? (brandId === 0
        ? [sql`${contacts.brandId} IS NULL`]
        : [eq(contacts.brandId, brandId)])
      : [];

    const atRiskVips = await db.select().from(contacts)
      .where(and(
        eq(contacts.financialSegment, 'VIP'),
        or(
          sql`${contacts.lastInteractionAt} IS NULL`,
          sql`${contacts.lastInteractionAt} < ${sevenDaysAgo}`
        ),
        ...brandConditions
      ))
      .limit(500);

    const inactiveContacts = await db.select().from(contacts)
      .where(and(
        sql`COALESCE(${contacts.leadScore}, 0) < 10`,
        ...brandConditions
      ))
      .limit(500);

    const analytics = await this.getBrandAnalytics();
    const lowConversionBrands = analytics.filter(b => parseFloat(b.conversionRate) < 0.5 && b.totalUsers > 0);

    return {
      atRiskVips,
      inactiveContacts,
      lowConversionBrands,
    };
  }
  
  // Nodes
  async getNodes(): Promise<Node[]> {
    return db.select().from(nodes).orderBy(desc(nodes.createdAt));
  }
  
  async getNode(id: number): Promise<Node | undefined> {
    const [node] = await db.select().from(nodes).where(eq(nodes.id, id));
    return node;
  }
  
  async getNodePerformanceStats(options?: {startDate?: Date; endDate?: Date}): Promise<{nodeId: number; nodeName: string; sent: number; opens: number; clicks: number; bounces: number; openRate: number; clickRate: number}[]> {
    const startDate = options?.startDate;
    const endDate = options?.endDate;
    
    // Build date filter conditions
    const sendQueueDateFilter = startDate && endDate 
      ? sql`AND sent_at >= ${startDate} AND sent_at < ${endDate}`
      : startDate 
        ? sql`AND sent_at >= ${startDate}`
        : sql``;
    
    const eventsDateFilter = startDate && endDate
      ? sql`AND timestamp >= ${startDate} AND timestamp < ${endDate}`
      : startDate
        ? sql`AND timestamp >= ${startDate}`
        : sql``;
    
    // Single efficient query using subqueries to aggregate all stats per node
    const result = await db.execute(sql`
      SELECT 
        n.id as node_id,
        n.name as node_name,
        COALESCE(sq.sent_count, 0) as sent,
        COALESCE(e.open_count, 0) as opens,
        COALESCE(e.click_count, 0) as clicks,
        COALESCE(e.bounce_count, 0) as bounces
      FROM nodes n
      LEFT JOIN (
        SELECT node_id, COUNT(*) as sent_count
        FROM send_queue
        WHERE status IN ('sent','delivered') AND node_id IS NOT NULL ${sendQueueDateFilter}
        GROUP BY node_id
      ) sq ON n.id = sq.node_id
      LEFT JOIN (
        SELECT 
          node_id,
          SUM(CASE WHEN event_type = 'opened' AND (meta->>'isBot' IS NULL OR (meta->>'isBot')::text != 'true') AND (meta->>'openSource' IS NULL OR (meta->>'openSource')::text != 'machine') THEN 1 ELSE 0 END) as open_count,
          SUM(CASE WHEN event_type = 'clicked' THEN 1 ELSE 0 END) as click_count,
          SUM(CASE WHEN event_type = 'bounced' THEN 1 ELSE 0 END) as bounce_count
        FROM events
        WHERE node_id IS NOT NULL ${eventsDateFilter}
        GROUP BY node_id
      ) e ON n.id = e.node_id
      ORDER BY n.created_at DESC
    `);
    
    return (result.rows as any[]).map(row => {
      const sent = Number(row.sent || 0);
      const opens = Number(row.opens || 0);
      const clicks = Number(row.clicks || 0);
      const bounces = Number(row.bounces || 0);
      const openRate = sent > 0 ? (opens / sent) * 100 : 0;
      const clickRate = sent > 0 ? (clicks / sent) * 100 : 0;
      
      return {
        nodeId: Number(row.node_id),
        nodeName: row.node_name as string,
        sent,
        opens,
        clicks,
        bounces,
        openRate: Math.round(openRate * 100) / 100,
        clickRate: Math.round(clickRate * 100) / 100
      };
    });
  }
  
  async getCampaignNodeStats(campaignId: number): Promise<{nodeId: number; nodeName: string; sent: number; opens: number; clicks: number; bounces: number; openRate: number; clickRate: number; botOpens: number; realOpens: number; realOpenRate: number}[]> {
    const result = await db.execute(sql`
      SELECT 
        n.id as node_id,
        n.name as node_name,
        COALESCE(sq.sent_count, 0) as sent,
        COALESCE(e.open_count, 0) as opens,
        COALESCE(e.click_count, 0) as clicks,
        COALESCE(e.bounce_count, 0) as bounces,
        COALESCE(e.bot_open_count, 0) as bot_opens,
        COALESCE(e.human_open_count, 0) as human_opens
      FROM nodes n
      LEFT JOIN (
        SELECT node_id, COUNT(*) as sent_count
        FROM send_queue
        WHERE status IN ('sent','delivered') AND node_id IS NOT NULL AND campaign_id = ${campaignId}
        GROUP BY node_id
      ) sq ON n.id = sq.node_id
      LEFT JOIN (
        SELECT 
          node_id,
          SUM(CASE WHEN event_type = 'opened' THEN 1 ELSE 0 END) as open_count,
          SUM(CASE WHEN event_type = 'opened' AND (meta->>'isBot')::text = 'true' THEN 1 ELSE 0 END) as bot_open_count,
          SUM(CASE WHEN event_type = 'opened' AND (meta->>'isBot' IS NULL OR (meta->>'isBot')::text != 'true') AND (meta->>'openSource' IS NULL OR (meta->>'openSource')::text != 'machine') THEN 1 ELSE 0 END) as human_open_count,
          SUM(CASE WHEN event_type = 'clicked' THEN 1 ELSE 0 END) as click_count,
          SUM(CASE WHEN event_type = 'bounced' THEN 1 ELSE 0 END) as bounce_count
        FROM events
        WHERE node_id IS NOT NULL AND campaign_id = ${campaignId}
        GROUP BY node_id
      ) e ON n.id = e.node_id
      WHERE sq.sent_count > 0 OR e.open_count > 0 OR e.click_count > 0 OR e.bounce_count > 0
      ORDER BY COALESCE(sq.sent_count, 0) DESC
    `);
    
    return (result.rows as any[]).map(row => {
      const sent = Number(row.sent || 0);
      const opens = Number(row.opens || 0);
      const clicks = Number(row.clicks || 0);
      const bounces = Number(row.bounces || 0);
      const botOpens = Number(row.bot_opens || 0);
      const realOpens = Number(row.human_opens || 0);
      const openRate = sent > 0 ? (opens / sent) * 100 : 0;
      const realOpenRate = sent > 0 ? (realOpens / sent) * 100 : 0;
      const clickRate = sent > 0 ? (clicks / sent) * 100 : 0;
      
      return {
        nodeId: Number(row.node_id),
        nodeName: row.node_name as string,
        sent,
        opens,
        clicks,
        bounces,
        openRate: Math.round(openRate * 100) / 100,
        clickRate: Math.round(clickRate * 100) / 100,
        botOpens,
        realOpens: Math.max(0, realOpens),
        realOpenRate: Math.round(realOpenRate * 100) / 100,
      };
    });
  }
  
  async createNode(node: InsertNode): Promise<Node> {
    const [created] = await db.insert(nodes).values(node).returning();
    return created;
  }
  
  async updateNode(
    id: number,
    data: Partial<Node>,
    context?: { userId?: number | null; ipAddress?: string | null; actor?: string | null }
  ): Promise<Node | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Node>;
    // T-AUDIT-NODE (2026-05-24, hardened post-architect): capture pre-image
    // and UPDATE atomically in a single transaction with SELECT … FOR UPDATE.
    // The earlier non-tx version had a race: two concurrent updateNode calls
    // could read the same pre-state and each log an audit row with stale
    // beforeState, breaking the transition chain. Wrapping in tx + row-lock
    // forces serialization on the row so audit beforeState ALWAYS equals
    // the actual pre-image of THIS update. The audit_log INSERT is still
    // wrapped in try/catch so a logging failure never aborts the primary
    // UPDATE — operator UX > audit perfection.
    const { before, updated } = await db.transaction(async (tx) => {
      const [b] = await tx.select().from(nodes).where(eq(nodes.id, id)).for("update");
      const [u] = await tx.update(nodes).set(updateData).where(eq(nodes.id, id)).returning();
      return { before: b, updated: u };
    });
    if (updated && before) {
      // Compute the minimal diff of *audited* fields only — secrets are
      // intentionally never written to audit_log even if they changed.
      const auditedFields: (keyof Node)[] = [
        "status", "type", "name", "host", "port", "username",
        "maxPerHour", "maxPerDay", "tier",
        "warmupEnabled", "warmupDay", "warmupStartedAt", "warmupTotalSent",
        "cooloffUntil", "dkimSelector", "dkimSelectorPending",
      ];
      const beforeSnapshot: Record<string, unknown> = {};
      const afterSnapshot: Record<string, unknown> = {};
      let mutated = false;
      for (const k of auditedFields) {
        const bv = (before as any)[k];
        const av = (updated as any)[k];
        // Compare via JSON to handle Date / nested values consistently.
        if (JSON.stringify(bv) !== JSON.stringify(av)) {
          beforeSnapshot[k as string] = bv ?? null;
          afterSnapshot[k as string] = av ?? null;
          mutated = true;
        }
      }
      if (mutated) {
        try {
          const { auditLog: auditLogTable } = await import("@shared/schema");
          // Stable action label: node_status_<new> for status flips, else node_update
          const action =
            beforeSnapshot.status !== undefined && afterSnapshot.status !== undefined
              ? `node_status_${afterSnapshot.status}`
              : "node_update";
          await db.insert(auditLogTable).values({
            userId: context?.userId ?? null,
            action,
            objectType: "node",
            objectId: id,
            beforeState: { name: before.name, type: before.type, ...beforeSnapshot },
            afterState: { name: updated.name, type: updated.type, ...afterSnapshot },
            ipAddress: context?.ipAddress ?? context?.actor ?? null,
          });
        } catch (e) {
          console.warn(`[storage.updateNode] audit_log write failed for node ${id}:`, e instanceof Error ? e.message : e);
        }
      }
    }
    return updated;
  }

  async incrementNodeSentCounters(id: number): Promise<void> {
    await db.execute(sql`UPDATE nodes SET sent_today = COALESCE(sent_today, 0) + 1, sent_this_hour = COALESCE(sent_this_hour, 0) + 1 WHERE id = ${id}`);
  }

  async incrementDomainSentCounter(id: number): Promise<void> {
    await db.execute(sql`UPDATE sending_domains SET sent_today = COALESCE(sent_today, 0) + 1 WHERE id = ${id}`);
  }
  
  async deleteNode(id: number): Promise<void> {
    await db.delete(nodes).where(eq(nodes.id, id));
  }
  
  // Sending Domains
  async getDomains(): Promise<SendingDomain[]> {
    return db.select().from(sendingDomains).orderBy(desc(sendingDomains.createdAt));
  }
  
  async getDomain(id: number): Promise<SendingDomain | undefined> {
    const [domain] = await db.select().from(sendingDomains).where(eq(sendingDomains.id, id));
    return domain;
  }
  
  async createDomain(domain: InsertSendingDomain): Promise<SendingDomain> {
    const [created] = await db.insert(sendingDomains).values(domain).returning();
    return created;
  }
  
  async updateDomain(id: number, data: Partial<SendingDomain>): Promise<SendingDomain | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<SendingDomain>;
    // Audit fix #3 (2026-05-13): capture pre-update warmup_status so we can
    // detect a transition into quarantined/burned and auto-detach the
    // domain from every active campaign's domain_ids array. Otherwise
    // operators have to manually run the detach (replit.md documents the
    // 2026-05-07 manual cleanup of quarantined domains 5+7 from 33
    // campaigns) and forgetting causes noisy `brain_domain_excluded`
    // warnings on every dispatch tick AND, worse, leaves the dispatcher
    // selecting a domain it then can't actually use.
    const [before] = await db.select({ status: sendingDomains.warmupStatus })
      .from(sendingDomains).where(eq(sendingDomains.id, id));
    const [updated] = await db.update(sendingDomains).set(updateData).where(eq(sendingDomains.id, id)).returning();
    if (
      updated &&
      before &&
      (updated.warmupStatus === "quarantined" || updated.warmupStatus === "burned") &&
      before.status !== updated.warmupStatus
    ) {
      // Fire-and-forget — do not block the caller, and do not let a sweep
      // failure roll back the status update (which is the more important
      // of the two operations: the domain MUST stop sending immediately).
      void this.detachDomainFromActiveCampaigns(id, updated.warmupStatus).catch(err => {
        console.error(`[storage.updateDomain] detach-on-quarantine failed for domain ${id}:`, err);
      });
    }
    return updated;
  }

  /**
   * Audit fix #3 (2026-05-13): remove a domain ID from every campaign's
   * `domain_ids` jsonb array in one SQL statement. Used when a domain
   * transitions to quarantined/burned. Does NOT touch `paused` campaigns
   * (no point churning them) or campaigns whose `domain_ids` doesn't
   * contain this id (no-op via the WHERE clause).
   */
  private async detachDomainFromActiveCampaigns(domainId: number, reason: string): Promise<void> {
    // Architect-review fix: the original single-statement UPDATE rebuilt
    // domain_ids from a subquery, which is a Read-Modify-Write in SQL form
    // — a concurrent UPDATE that added a different domain to the same
    // campaign between our read and our write would be silently lost.
    //
    // Fix: per-row UPDATE inside a transaction, with row locks via
    // SELECT … FOR UPDATE so any concurrent writer waits for us. We
    // re-read the locked row's domain_ids inside the lock window, then
    // write back the filtered array. Since we hold the row lock until
    // commit, the next writer will see our committed value as the
    // pre-image.
    let detachedCount = 0;
    await db.transaction(async (tx) => {
      const targets = await tx.execute(sql`
        SELECT id, domain_ids
          FROM campaigns
         WHERE status IN ('sent', 'sending', 'scheduled', 'active')
           AND domain_ids @> to_jsonb(${domainId}::int)
         FOR UPDATE
      `);
      const rows = ((targets as any).rows || []) as Array<{ id: number; domain_ids: unknown }>;
      for (const row of rows) {
        const arr = Array.isArray(row.domain_ids) ? (row.domain_ids as unknown[]) : [];
        const next = arr.filter(v => Number(v) !== domainId);
        await tx.execute(sql`
          UPDATE campaigns
             SET domain_ids = ${JSON.stringify(next)}::jsonb,
                 updated_at = NOW()
           WHERE id = ${row.id}
        `);
        detachedCount++;
      }
    });
    if (detachedCount > 0) {
      console.log(`[storage] Auto-detached domain ${domainId} (status=${reason}) from ${detachedCount} active campaigns`);
    }
  }
  
  async deleteDomain(id: number): Promise<void> {
    await db.delete(sendingDomains).where(eq(sendingDomains.id, id));
  }
  
  // Campaigns
  async getCampaigns(): Promise<Campaign[]> {
    return db.select().from(campaigns).orderBy(desc(campaigns.createdAt));
  }
  
  async getCampaign(id: number): Promise<Campaign | undefined> {
    const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, id));
    return campaign;
  }
  
  async createCampaign(campaign: InsertCampaign): Promise<Campaign> {
    if (!campaign.domainIds || (Array.isArray(campaign.domainIds) && (campaign.domainIds as number[]).length === 0)) {
      const allDomains = await db.select({ id: sendingDomains.id })
        .from(sendingDomains)
        .where(sql`${sendingDomains.warmupStatus} != 'paused'`);
      if (allDomains.length > 0) {
        (campaign as any).domainIds = allDomains.map(d => d.id);
      }
    }
    const [created] = await db.insert(campaigns).values(campaign as any).returning();
    return created;
  }
  
  async updateCampaign(id: number, data: Partial<Campaign>): Promise<Campaign | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Campaign>;
    const cleanData: Record<string, any> = {};
    for (const [key, value] of Object.entries(updateData)) {
      if (value !== undefined) {
        cleanData[key] = value;
      }
    }
    cleanData.updatedAt = new Date();

    // S8 (2026-05-07, architect round 3): audit insert now happens
    // OUTSIDE the main transaction so an audit-write failure can never
    // abort and roll back the underlying state change. Postgres aborts
    // a whole transaction on the first statement error, so a
    // try/catch INSIDE the tx around tx.insert(auditLog) does NOT
    // preserve the state change — the COMMIT becomes a ROLLBACK. We
    // therefore run the locked read + update in one tx, capture the
    // before/after, then fire the audit insert as a best-effort
    // separate statement after commit. The `SELECT … FOR UPDATE`
    // serializes concurrent writers so beforeStatus is consistent.
    let beforeStatus: string | undefined;
    let beforeName: string | undefined;
    const updated = await db.transaction(async (tx) => {
      if (cleanData.status !== undefined || cleanData.totalRecipients !== undefined) {
        const lockRes = await tx.execute<{ status: string; name: string }>(sql`
          SELECT status, name FROM campaigns WHERE id = ${id} FOR UPDATE
        `);
        const existing = (lockRes as any).rows?.[0];
        beforeStatus = existing?.status;
        beforeName = existing?.name;
      }
      const [u] = await tx.update(campaigns).set(cleanData).where(eq(campaigns.id, id)).returning();
      return u;
    });
    if (updated && beforeStatus !== undefined && updated.status !== beforeStatus) {
      // Best-effort audit write — fire and forget.
      writeCampaignStatusAudit({
        campaignId: id,
        beforeStatus,
        afterStatus: updated.status,
        beforeName,
        afterName: updated.name,
        path: "internal:storage.updateCampaign",
      });
    }
    return updated;
  }
  
  async tryTransitionCampaignStatus(id: number, fromStatus: string, toStatus: string): Promise<Campaign | undefined> {
    // S8 (2026-05-07, architect round 3): CAS-style transition used by
    // auto-sender.completeCampaignOrRollover (sending→sent) and similar
    // internal flows. Race-free by construction — WHERE clause pins
    // fromStatus. Audit insert is best-effort POST-commit so it cannot
    // roll back the state transition if it fails (see updateCampaign
    // for the pg-tx-abort rationale).
    const [updated] = await db.update(campaigns)
      .set({ status: toStatus, updatedAt: new Date() })
      .where(and(eq(campaigns.id, id), eq(campaigns.status, fromStatus)))
      .returning();
    if (updated) {
      writeCampaignStatusAudit({
        campaignId: id,
        beforeStatus: fromStatus,
        afterStatus: toStatus,
        beforeName: updated.name,
        afterName: updated.name,
        path: "internal:storage.tryTransitionCampaignStatus",
      });
    }
    return updated;
  }

  async tryClaimCampaignForSending(id: number, fromStatus: string): Promise<Campaign | undefined> {
    // Combines transaction-scoped advisory lock + atomic conditional status transition.
    // pg_try_advisory_xact_lock auto-releases at COMMIT/ROLLBACK so it is pool-safe (no
    // session-leak risk that pg_try_advisory_lock has under a connection pool).
    // 2-key form (namespace=7423, key=campaignId) gives explicit namespace isolation
    // against any other app sharing this database.
    // Audit insert is best-effort POST-commit (see updateCampaign rationale).
    const updated = await db.transaction(async (tx) => {
      const lockRes = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(7423::int, ${id}::int) AS locked`);
      const locked = (lockRes as any).rows?.[0]?.locked === true;
      if (!locked) {
        return undefined;
      }
      const [u] = await tx.update(campaigns)
        .set({ status: "sending", updatedAt: new Date() })
        .where(and(eq(campaigns.id, id), eq(campaigns.status, fromStatus)))
        .returning();
      return u;
    });
    if (updated) {
      writeCampaignStatusAudit({
        campaignId: id,
        beforeStatus: fromStatus,
        afterStatus: "sending",
        beforeName: updated.name,
        afterName: updated.name,
        path: "internal:storage.tryClaimCampaignForSending",
      });
    }
    return updated;
  }

  async updateCampaignCheckpoint(id: number, lastProcessedId: number): Promise<boolean> {
    // Audit 2026-07-11 (checkpoint monotonicity): the checkpoint is a resume
    // cursor — if a slow/stale writer lands AFTER a faster one, an unguarded
    // UPDATE would move the cursor BACKWARDS and the next resume would
    // re-enqueue already-processed contacts (duplicate sends). Only ever
    // advance the cursor forward.
    const result = await db.update(campaigns).set({
      lastProcessedId,
      checkpointUpdatedAt: new Date(),
    }).where(and(
      eq(campaigns.id, id),
      or(
        isNull(campaigns.lastProcessedId),
        lt(campaigns.lastProcessedId, lastProcessedId),
      ),
    ));
    // Returns whether the cursor actually advanced — false means a stale
    // (backwards / duplicate) write was safely ignored.
    return ((result as any).rowCount || 0) > 0;
  }
  
  async deleteCampaign(id: number): Promise<void> {
    // Delete related records first to avoid FK constraint violations
    await db.delete(events).where(eq(events.campaignId, id));
    await db.delete(sendQueue).where(eq(sendQueue.campaignId, id));
    await db.delete(campaigns).where(eq(campaigns.id, id));
  }
  
  // Templates
  async getTemplates(): Promise<Template[]> {
    return db.select().from(templates).orderBy(desc(templates.updatedAt));
  }
  
  async getTemplate(id: number): Promise<Template | undefined> {
    const [template] = await db.select().from(templates).where(eq(templates.id, id));
    return template;
  }
  
  async createTemplate(template: InsertTemplate): Promise<Template> {
    const [created] = await db.insert(templates).values(template as any).returning();
    return created;
  }
  
  async updateTemplate(id: number, data: Partial<Template>): Promise<Template | undefined> {
    const existing = await this.getTemplate(id);
    if (!existing) return undefined;
    
    const { id: _id, createdAt, ...updateData } = data as Partial<Template>;
    const [updated] = await db.update(templates).set({
      ...updateData,
      version: (existing.version || 1) + 1,
      updatedAt: new Date(),
    }).where(eq(templates.id, id)).returning();
    return updated;
  }
  
  async deleteTemplate(id: number): Promise<void> {
    await db.delete(templates).where(eq(templates.id, id));
  }
  
  // Contacts
  async getContacts(options?: { limit?: number; offset?: number; brandId?: number; search?: string }): Promise<{ contacts: Contact[]; total: number }> {
    const { limit = 50, offset = 0, brandId, search } = options || {};
    
    let whereConditions: any[] = [];
    if (brandId) {
      whereConditions.push(eq(contacts.brandId, brandId));
    }
    if (search) {
      whereConditions.push(
        or(
          ilike(contacts.email, `%${search}%`),
          ilike(contacts.firstName, `%${search}%`),
          ilike(contacts.lastName, `%${search}%`)
        )
      );
    }
    
    const whereClause = whereConditions.length > 0 ? and(...whereConditions) : undefined;
    
    const [countResult] = await db.select({ count: sql<number>`count(*)` }).from(contacts).where(whereClause);
    const total = Number(countResult?.count || 0);
    
    let query = db.select().from(contacts);
    if (whereClause) {
      query = query.where(whereClause) as typeof query;
    }
    const result = await query.orderBy(desc(contacts.createdAt)).limit(limit).offset(offset);
    
    return { contacts: result, total };
  }
  
  async getAllContacts(brandId?: number): Promise<Contact[]> {
    if (brandId) {
      return db.select().from(contacts).where(eq(contacts.brandId, brandId)).orderBy(desc(contacts.createdAt));
    }
    return db.select().from(contacts).orderBy(desc(contacts.createdAt));
  }
  
  async getContact(id: number): Promise<Contact | undefined> {
    const [contact] = await db.select().from(contacts).where(eq(contacts.id, id));
    return contact;
  }
  
  async createContact(contact: InsertContact): Promise<Contact> {
    const [created] = await db.insert(contacts).values(contact).returning();
    return created;
  }
  
  async updateContact(id: number, data: Partial<Contact>): Promise<Contact | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Contact>;
    const [updated] = await db.update(contacts).set(updateData).where(eq(contacts.id, id)).returning();
    return updated;
  }
  
  async deleteContact(id: number): Promise<void> {
    // 2026-05-07 (DB integrity sweep, architect round 2): wrap delete
    // in a tx, lock the contact row first, then clean up send_queue
    // rows before deleting the contact. send_queue.contact_id is
    // `bigint` while contacts.id is `serial` (integer) so a Postgres FK
    // could not be defined — NOTHING enforces referential integrity at
    // the DB layer. Without this cleanup, every plain DELETE leaks
    // send_queue rows (1147 such orphans were found in the April 2026
    // integrity sweep, all from campaigns 56/57/64-67). list_contacts
    // and segment_contacts have ON DELETE CASCADE on their contact_id
    // FKs so they self-clean. events.contact_id has a FK without
    // cascade — Postgres will block the contact delete if events exist,
    // which is the correct legacy behavior (use purgeContactData for
    // GDPR forced-delete).
    //
    // The `SELECT … FOR UPDATE` row-lock CLOSES the race window when
    // paired with createQueueItem's `FOR KEY SHARE` lock in its EXISTS
    // subquery (post-2026-05-07 architect round 3). FOR UPDATE conflicts
    // with FOR KEY SHARE per Postgres docs, so any concurrent enqueue
    // for this contact will block on our lock until commit, then see
    // 0 rows in the contacts table and abort the insert. The deferred
    // type-conversion migration (drizzle/migrations/manual_send_queue_fk_20260507.sql)
    // is still the cleanest long-term fix because it lets us simplify
    // back to a plain DELETE that the DB enforces via FK CASCADE.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM contacts WHERE id = ${id} FOR UPDATE`);
      await tx.delete(sendQueue).where(eq(sendQueue.contactId, id));
      await tx.delete(contacts).where(eq(contacts.id, id));
    });
  }
  
  async getContactByEmail(email: string): Promise<Contact | undefined> {
    const [contact] = await db.select().from(contacts).where(eq(contacts.email, email.toLowerCase()));
    return contact;
  }
  
  async getContactByEmailAndBrand(email: string, brandId: number | null): Promise<Contact | undefined> {
    const emailLower = email.toLowerCase();
    if (brandId === null) {
      // Look for contacts with no brand assigned
      const [contact] = await db.select().from(contacts)
        .where(and(eq(contacts.email, emailLower), isNull(contacts.brandId)));
      return contact;
    }
    // Look for contacts with the specific brand
    const [contact] = await db.select().from(contacts)
      .where(and(eq(contacts.email, emailLower), eq(contacts.brandId, brandId)));
    return contact;
  }

  async getContactByExternalIdAndBrand(externalUserId: string, brandId: number): Promise<Contact | undefined> {
    // Audit 2026-07-11 (bulk-update silent miss): the /api/v1/contacts/bulk-update
    // externalUserId path used to fetch up to 10,000 brand contacts and scan them
    // in memory — contacts beyond the first 10k were silently reported notFound.
    // Direct indexed lookup finds every contact regardless of brand size.
    const [contact] = await db.select().from(contacts)
      .where(and(eq(contacts.externalUserId, externalUserId), eq(contacts.brandId, brandId)))
      .limit(1);
    return contact;
  }
  
  async getContactByExternalUserId(externalUserId: string): Promise<Contact | undefined> {
    const [contact] = await db.select().from(contacts)
      .where(eq(contacts.externalUserId, externalUserId));
    return contact;
  }
  
  async getLeaderboard(limit: number = 100, country?: string): Promise<Contact[]> {
    if (country) {
      return db.select().from(contacts)
        .where(and(eq(contacts.status, "active"), eq(contacts.country, country)))
        .orderBy(desc(contacts.leadScore))
        .limit(limit);
    }
    return db.select().from(contacts)
      .where(eq(contacts.status, "active"))
      .orderBy(desc(contacts.leadScore))
      .limit(limit);
  }
  
  async getContactHealthStats(): Promise<{ active: number; inactive: number; blacklisted: number; other: number }> {
    // Audit 2026-07-11 (unbounded load): previously SELECTed every contact's
    // status row (295k+ rows) into Node memory per dashboard hit just to count
    // them. Aggregate in SQL instead — constant memory, one indexed scan.
    const rows = await db.select({
      status: contacts.status,
      count: sql<number>`count(*)::int`,
    }).from(contacts).groupBy(contacts.status);
    let active = 0, inactive = 0, blacklisted = 0, other = 0;
    for (const r of rows) {
      const n = Number(r.count) || 0;
      if (r.status === "active") active += n;
      else if (r.status === "inactive") inactive += n;
      else if (r.status === "blacklisted") blacklisted += n;
      else other += n;
    }
    return { active, inactive, blacklisted, other };
  }
  
  async recordOpen(contactId: number, campaignId?: number, isBot?: boolean, extraMeta?: Record<string, unknown>): Promise<void> {
    await db.transaction(async (tx) => {
      const [contact] = await tx.select().from(contacts).where(eq(contacts.id, contactId)).limit(1);

      if (contact && !isBot) {
        await tx.update(contacts).set({
          leadScore: sql`COALESCE(${contacts.leadScore}, 0) + 5`,
          lastInteractionAt: new Date(),
        }).where(eq(contacts.id, contactId));
      }

      let nodeId: number | undefined;
      let sendQueueId: number | undefined;
      let provider: string | undefined;
      let validCampaignId: number | undefined;
      if (campaignId) {
        // ATTRIBUTION FIX: capture send_queue.id alongside node_id so the
        // resulting `opened` event row carries its FK back to the original
        // send. Without this, events.send_queue_id is NULL and unique-by-
        // recipient open/click counts collapse to 0 in analytics.
        const [queueItem] = await tx.select({ id: sendQueue.id, nodeId: sendQueue.nodeId })
          .from(sendQueue)
          .where(and(
            eq(sendQueue.contactId, contactId),
            eq(sendQueue.campaignId, campaignId)
          ))
          .orderBy(desc(sendQueue.id))
          .limit(1);
        nodeId = queueItem?.nodeId ?? undefined;
        sendQueueId = queueItem?.id ?? undefined;
        if (nodeId) {
          const [node] = await tx.select({ type: nodes.type }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
          provider = node?.type ?? undefined;
        }

        const [campaign] = await tx.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
        if (campaign) {
          validCampaignId = campaignId;
          const botFilter = isBot
            ? sql`(${events.meta}->>'isBot')::text = 'true'`
            : sql`(${events.meta}->>'isBot' IS NULL OR (${events.meta}->>'isBot')::text != 'true')`;
          const alreadyOpened = await tx.select({ id: events.id })
            .from(events)
            .where(and(
              eq(events.eventType, "opened"),
              eq(events.contactId, contactId),
              eq(events.campaignId, campaignId),
              botFilter
            ))
            .limit(1);
          if (alreadyOpened.length === 0) {
            if (isBot) {
              await tx.update(campaigns).set({
                botOpenCount: sql`COALESCE(${campaigns.botOpenCount}, 0) + 1`,
              }).where(eq(campaigns.id, campaignId));
            } else {
              await tx.update(campaigns).set({
                openCount: sql`COALESCE(${campaigns.openCount}, 0) + 1`,
              }).where(eq(campaigns.id, campaignId));
            }
          }
        }
      }

      const meta: Record<string, unknown> = { ...(extraMeta || {}) };
      if (isBot) meta.isBot = true;

      try {
        await tx.insert(events).values({
          eventType: "opened",
          provider,
          contactId: contact ? contactId : undefined,
          campaignId: validCampaignId,
          nodeId,
          sendQueueId,
          meta,
        });
      } catch (err: any) {
        if (err?.code === '23503') {
          await tx.insert(events).values({
            eventType: "opened",
            provider,
            nodeId,
            sendQueueId,
            meta,
          });
        } else {
          throw err;
        }
      }
    });
  }
  
  async recordClick(contactId: number, campaignId?: number, extraMeta?: Record<string, unknown>): Promise<void> {
    await db.transaction(async (tx) => {
      const contact = await this.getContact(contactId);
      
      if (contact) {
        await tx.update(contacts).set({
          leadScore: sql`COALESCE(${contacts.leadScore}, 0) + 15`,
          lastInteractionAt: new Date(),
        }).where(eq(contacts.id, contactId));
      }
      
      let nodeId: number | undefined;
      let sendQueueId: number | undefined;
      let provider: string | undefined;
      let validCampaignId: number | undefined;
      if (campaignId) {
        // ATTRIBUTION FIX: see recordOpen for rationale.
        const [queueItem] = await tx.select({ id: sendQueue.id, nodeId: sendQueue.nodeId })
          .from(sendQueue)
          .where(and(
            eq(sendQueue.contactId, contactId),
            eq(sendQueue.campaignId, campaignId)
          ))
          .orderBy(desc(sendQueue.id))
          .limit(1);
        nodeId = queueItem?.nodeId ?? undefined;
        sendQueueId = queueItem?.id ?? undefined;
        if (nodeId) {
          const [node] = await tx.select({ type: nodes.type }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
          provider = node?.type ?? undefined;
        }
        
        const campaign = await this.getCampaign(campaignId);
        if (campaign) {
          validCampaignId = campaignId;

          const alreadyClicked = await tx.select({ id: events.id })
            .from(events)
            .where(and(
              eq(events.eventType, "clicked"),
              eq(events.contactId, contactId),
              eq(events.campaignId, campaignId)
            ))
            .limit(1);
          if (alreadyClicked.length === 0) {
            await tx.update(campaigns).set({
              clickCount: sql`COALESCE(${campaigns.clickCount}, 0) + 1`,
            }).where(eq(campaigns.id, campaignId));
          }

          const alreadyOpened = await tx.select({ id: events.id })
            .from(events)
            .where(and(
              eq(events.eventType, "opened"),
              eq(events.contactId, contactId),
              eq(events.campaignId, campaignId)
            ))
            .limit(1);
          if (alreadyOpened.length === 0) {
            await tx.update(campaigns).set({
              openCount: sql`COALESCE(${campaigns.openCount}, 0) + 1`,
            }).where(eq(campaigns.id, campaignId));
            try {
              await tx.insert(events).values({
                eventType: "opened",
                provider,
                contactId: contact ? contactId : undefined,
                campaignId: validCampaignId,
                nodeId,
                sendQueueId,
                meta: { impliedByClick: true },
              });
            } catch (e) { console.warn(`[storage] implied_open_event_insert_failed: ${e instanceof Error ? e.message : e}`); }
          }
        }
      }
      
      const clickMeta: Record<string, unknown> = { ...(extraMeta || {}) };

      try {
        await tx.insert(events).values({
          eventType: "clicked",
          provider,
          contactId: contact ? contactId : undefined,
          campaignId: validCampaignId,
          nodeId,
          sendQueueId,
          meta: clickMeta,
        });
      } catch (err: any) {
        if (err?.code === '23503') {
          await tx.insert(events).values({
            eventType: "clicked",
            provider,
            nodeId,
            sendQueueId,
            meta: clickMeta,
          });
        } else {
          throw err;
        }
      }
    });
  }
  
  async applyWeeklyDecay(): Promise<number> {
    const result = await db.execute(
      sql`UPDATE ${contacts} SET lead_score = GREATEST(0, lead_score - 1) WHERE lead_score > 0`
    );
    return Number(result.rowCount ?? 0);
  }
  
  async markInactiveContacts(daysThreshold: number = 90): Promise<number> {
    const thresholdDate = new Date();
    thresholdDate.setDate(thresholdDate.getDate() - daysThreshold);
    
    const result = await db.execute(
      sql`UPDATE ${contacts} SET status = 'inactive' 
          WHERE status = 'active' 
          AND (
            (last_interaction_at IS NULL AND created_at < ${thresholdDate})
            OR (last_interaction_at IS NOT NULL AND last_interaction_at < ${thresholdDate})
          )`
    );
    return Number(result.rowCount ?? 0);
  }
  
  // Lists
  async getLists(): Promise<List[]> {
    return db.select().from(lists).orderBy(desc(lists.createdAt));
  }
  
  async getList(id: number): Promise<List | undefined> {
    const [list] = await db.select().from(lists).where(eq(lists.id, id));
    return list;
  }
  
  async createList(list: InsertList): Promise<List> {
    const [created] = await db.insert(lists).values(list).returning();
    return created;
  }
  
  async updateList(id: number, data: Partial<List>): Promise<List | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<List>;
    const [updated] = await db.update(lists).set(updateData).where(eq(lists.id, id)).returning();
    return updated;
  }
  
  async deleteList(id: number): Promise<void> {
    await db.delete(lists).where(eq(lists.id, id));
  }
  
  // Segments
  async getSegments(): Promise<Segment[]> {
    return db.select().from(segments).orderBy(desc(segments.createdAt));
  }
  
  async getSegment(id: number): Promise<Segment | undefined> {
    const [segment] = await db.select().from(segments).where(eq(segments.id, id));
    return segment;
  }
  
  async createSegment(segment: InsertSegment): Promise<Segment> {
    const [created] = await db.insert(segments).values(segment as any).returning();
    return created;
  }
  
  async updateSegment(id: number, data: Partial<Segment>): Promise<Segment | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Segment>;
    const [updated] = await db.update(segments).set(updateData).where(eq(segments.id, id)).returning();
    return updated;
  }
  
  async deleteSegment(id: number): Promise<void> {
    await db.delete(segments).where(eq(segments.id, id));
  }
  
  // Send Queue
  async getQueue(status?: string): Promise<SendQueue[]> {
    if (status) {
      return db.select().from(sendQueue)
        .where(eq(sendQueue.status, status))
        .orderBy(desc(sendQueue.createdAt))
        .limit(500);
    }
    // When no status filter, prioritize active items (queued/sending) over completed (sent)
    // Order: queued first, then sending, then failed, then sent (using CASE ordering)
    return db.select().from(sendQueue)
      .orderBy(
        sql`CASE 
          WHEN ${sendQueue.status} = 'queued' THEN 1 
          WHEN ${sendQueue.status} = 'sending' THEN 2 
          WHEN ${sendQueue.status} = 'failed' THEN 3 
          WHEN ${sendQueue.status} = 'sent' THEN 4 
          ELSE 5 
        END`,
        desc(sendQueue.createdAt)
      )
      .limit(500);
  }

  async getQueueByCampaign(campaignId: number, status?: string, limit: number = 100): Promise<SendQueue[]> {
    const now = new Date();
    if (status === "pending") {
      return db.select().from(sendQueue)
        .where(and(
          eq(sendQueue.campaignId, campaignId),
          or(
            eq(sendQueue.status, "pending"),
            and(
              eq(sendQueue.status, "deferred"),
              or(
                isNull(sendQueue.scheduledSendTime),
                lte(sendQueue.scheduledSendTime, now)
              )
            )
          )
        ))
        .orderBy(sendQueue.createdAt)
        .limit(limit);
    }
    if (status) {
      return db.select().from(sendQueue)
        .where(and(eq(sendQueue.campaignId, campaignId), eq(sendQueue.status, status)))
        .orderBy(sendQueue.createdAt)
        .limit(limit);
    }
    return db.select().from(sendQueue)
      .where(eq(sendQueue.campaignId, campaignId))
      .orderBy(sendQueue.createdAt)
      .limit(limit);
  }

  async getQueueCountByCampaign(campaignId: number, status?: string): Promise<number> {
    const conditions = [eq(sendQueue.campaignId, campaignId)];
    if (status) {
      conditions.push(eq(sendQueue.status, status));
    }
    const result = await db.select({ count: sql<number>`count(*)::int` })
      .from(sendQueue)
      .where(and(...conditions));
    return result[0]?.count || 0;
  }
  
  async getQueueCountByStatus(status: string): Promise<number> {
    const result = await db.select({ count: sql<number>`count(*)::int` })
      .from(sendQueue)
      .where(eq(sendQueue.status, status));
    return result[0]?.count || 0;
  }

  async getQueueDepthByStatus(): Promise<Record<string, number>> {
    const result = await db.select({
      status: sendQueue.status,
      count: sql<number>`count(*)::int`,
    }).from(sendQueue).groupBy(sendQueue.status);
    const depth: Record<string, number> = {};
    for (const row of result) {
      depth[row.status] = row.count;
    }
    return depth;
  }

  async getQueueBySource(source: string, status?: string, limit?: number, respectSchedule: boolean = false): Promise<SendQueue[]> {
    const conditions = [eq(sendQueue.source, source)];
    if (status) {
      conditions.push(eq(sendQueue.status, status));
    }
    if (respectSchedule) {
      conditions.push(
        sql`(${sendQueue.scheduledSendTime} IS NULL OR ${sendQueue.scheduledSendTime} <= NOW())`
      );
    }
    let query = db.select().from(sendQueue)
      .where(and(...conditions))
      .orderBy(
        sql`CASE WHEN ${sendQueue.priority} = 'high' THEN 1 WHEN ${sendQueue.priority} = 'normal' THEN 2 ELSE 3 END`,
        sendQueue.createdAt
      );
    if (limit) {
      query = query.limit(limit) as any;
    }
    return query;
  }

  async getQueueItem(id: number): Promise<SendQueue | undefined> {
    const [item] = await db.select().from(sendQueue).where(eq(sendQueue.id, id));
    return item;
  }

  async getQueueItemByContactAndCampaign(contactId: number, campaignId: number): Promise<SendQueue | undefined> {
    const [item] = await db.select().from(sendQueue)
      .where(and(eq(sendQueue.contactId, contactId), eq(sendQueue.campaignId, campaignId)))
      .orderBy(desc(sendQueue.id))
      .limit(1);
    return item;
  }

  async getPendingBrainQueueItem(contactId: number, campaignId: number): Promise<SendQueue | undefined> {
    const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const [item] = await db.select().from(sendQueue)
      .where(and(
        eq(sendQueue.contactId, contactId),
        eq(sendQueue.campaignId, campaignId),
        eq(sendQueue.source, "brain_api"),
        or(
          inArray(sendQueue.status, ["queued", "processing", "pending"]),
          and(
            inArray(sendQueue.status, ["sent", "delivered"]),
            gte(sendQueue.createdAt, fourHoursAgo),
          ),
        ),
      ))
      .orderBy(desc(sendQueue.createdAt))
      .limit(1);
    return item;
  }
  
  async getQueueItemByProviderMessageId(messageId: string): Promise<SendQueue | undefined> {
    const [item] = await db.select().from(sendQueue)
      .where(eq(sendQueue.providerMessageId, messageId))
      .limit(1);
    return item;
  }

  // Wave D iteration 2 — atomic ownership claim for a single queue item.
  // Used by Brain's immediate-send fast path to take exclusive ownership of
  // a row before calling sendEmail(), eliminating the race where the
  // worker's claimQueueItems() loop could grab the same row in parallel.
  // The conditional WHERE also enforces the campaign deny-list at the SQL
  // level — paused/draft/archived/etc campaigns leave the row in 'queued'
  // state for auto-resume. Returns null if the row was already claimed by
  // another worker OR if the campaign is non-sendable. MUST stay in
  // lock-step with claimQueueItems' deny-list (verified by tests).
  async claimSpecificQueueItem(queueItemId: number): Promise<SendQueue | null> {
    const result = await db.execute(sql`
      UPDATE send_queue
      SET status = 'processing', processing_started_at = NOW()
      WHERE id = ${queueItemId}
        AND status = 'queued'
        AND NOT EXISTS (
          SELECT 1 FROM campaigns c
          WHERE c.id = send_queue.campaign_id
            AND c.status IN ('paused', 'draft', 'archived', 'completed', 'stopped', 'cancelled')
        )
      RETURNING *
    `);
    return (result.rows[0] as unknown as SendQueue) ?? null;
  }

  async createQueueItem(item: InsertSendQueue): Promise<SendQueue> {
    // Wave D defense-in-depth — storage-boundary gate. Closes ALL bypass
    // paths (current and future) where a caller forgets to check campaign
    // status before enqueueing. Architect review (2026-05-04) flagged
    // /api/queue, /api/campaigns/:id/send and any future direct caller.
    // We check at the storage boundary so the gate is uniform regardless
    // of which route added the row. Throws CampaignNotSendableError so the
    // route handler can choose to map to HTTP 200 skipped (best practice)
    // or let it bubble as 500 (still better than silently sending).
    if (item.campaignId != null) {
      const { NON_SENDABLE_CAMPAIGN_STATES, CampaignNotSendableError } =
        await import("./utils/campaign-status");
      const campaignRow = await db.execute(sql`
        SELECT status FROM campaigns WHERE id = ${item.campaignId} LIMIT 1
      `);
      const campaignStatus = (campaignRow.rows[0] as any)?.status as string | undefined;
      if (campaignStatus && NON_SENDABLE_CAMPAIGN_STATES.has(campaignStatus)) {
        throw new CampaignNotSendableError(item.campaignId, campaignStatus);
      }
    }

    const contactIdStr = item.contactId != null ? String(item.contactId) : null;
    // 2026-05-07 (DB integrity sweep, architect round 2): when contactId
    // is supplied, use INSERT…SELECT…WHERE EXISTS so the row is only
    // inserted if the contact actually exists in the same statement
    // (atomic — TOCTOU-free even under concurrent contact deletion).
    // If the contact was deleted between the caller's check and our
    // insert, this returns 0 rows and we throw with a clear message
    // instead of silently creating an orphan. NULL contactId is allowed
    // (some Brain pushes legitimately have no contact reference yet).
    const result = await db.execute(sql`
      INSERT INTO send_queue (campaign_id, contact_id, node_id, sending_domain_id, status, priority, scheduled_send_time, source, correlation_id, brain_payload)
      SELECT
        ${item.campaignId ?? null},
        ${contactIdStr}::bigint,
        ${item.nodeId ?? null},
        ${item.sendingDomainId ?? null},
        ${item.status ?? 'queued'},
        ${item.priority ?? 'normal'},
        ${item.scheduledSendTime ?? null},
        ${item.source ?? 'campaign'},
        ${item.correlationId ?? null},
        ${item.brainPayload ? JSON.stringify(item.brainPayload) : null}::jsonb
      WHERE ${contactIdStr}::bigint IS NULL
         OR EXISTS (SELECT 1 FROM contacts WHERE id = ${contactIdStr}::bigint FOR KEY SHARE)
      RETURNING *
    `);
    if (result.rows.length === 0) {
      throw new Error(`createQueueItem: contact_id=${item.contactId} does not exist (would have created an orphan send_queue row)`);
    }
    return result.rows[0] as unknown as SendQueue;
  }
  
  async wasContactQueuedToday(campaignId: number, contactId: number): Promise<boolean> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    
    const result = await db.select({ count: sql<number>`count(*)` })
      .from(sendQueue)
      .where(and(
        eq(sendQueue.campaignId, campaignId),
        eq(sendQueue.contactId, contactId),
        gte(sendQueue.createdAt, cutoff)
      ));
    return Number(result[0]?.count ?? 0) > 0;
  }

  async getContactIdsQueuedToday(campaignId: number): Promise<Set<number>> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await db.selectDistinct({ contactId: sendQueue.contactId })
      .from(sendQueue)
      .where(and(
        eq(sendQueue.campaignId, campaignId),
        gte(sendQueue.createdAt, cutoff)
      ));
    const set = new Set<number>();
    for (const r of rows) {
      if (r.contactId != null) set.add(r.contactId);
    }
    return set;
  }
  
  async updateQueueItem(id: number, data: Partial<SendQueue>): Promise<SendQueue | undefined> {
    // 2026-05-07 (DB integrity sweep, architect round 2): strip immutable
    // fields. id/createdAt were already protected; contactId/campaignId
    // must NEVER be re-pointed because that would re-bind a queued send
    // to a different recipient/campaign and could create orphans (no FK
    // on contact_id, see deleteContact for the full type-mismatch
    // explanation). If a caller wants to retarget a row, the correct
    // pattern is delete-and-reinsert via createQueueItem so the EXISTS
    // check fires.
    const { id: _id, createdAt, contactId, campaignId, ...updateData } = data as Partial<SendQueue>;
    if (contactId !== undefined || campaignId !== undefined) {
      console.warn(`[updateQueueItem] ignored attempt to mutate immutable field(s) on queue row ${id}: ${[contactId !== undefined && 'contactId', campaignId !== undefined && 'campaignId'].filter(Boolean).join(', ')}`);
    }
    // T003 / P2 (2026-05-19): auto-derive failure_class when caller transitions
    // to status='failed' without an explicit classification. Centralizes the
    // classification at the storage edge so the 23 status='failed' write sites
    // in brain-queue-worker.ts and multi-node-processor.ts get the right
    // taxonomy "for free" without invasive per-site edits — same heuristic the
    // backfill in manual_failure_class_20260519.sql uses. Explicit overrides
    // (e.g. handleCapacityDeferral stamping 'capacity_expired') are respected.
    if (updateData.status === "failed" && updateData.failureClass === undefined) {
      updateData.failureClass = classifyFailure(updateData.error as string | null | undefined);
    }
    const [updated] = await db.update(sendQueue).set(updateData).where(eq(sendQueue.id, id)).returning();
    return updated;
  }
  
  async deleteQueueItem(id: number): Promise<void> {
    await db.delete(sendQueue).where(eq(sendQueue.id, id));
  }
  
  // Events
  async getEvents(type?: string, limit: number = 500): Promise<Event[]> {
    if (type) {
      return db.select().from(events).where(eq(events.eventType, type)).orderBy(desc(events.timestamp)).limit(limit);
    }
    return db.select().from(events).orderBy(desc(events.timestamp)).limit(limit);
  }
  
  async createEvent(event: InsertEvent): Promise<Event> {
    const [created] = await db.insert(events).values(event).returning();
    return created;
  }
  
  // Suppression
  async getSuppressions(): Promise<Suppression[]> {
    return db.select().from(suppression).orderBy(desc(suppression.createdAt));
  }

  async getSuppressionsPaged(limit: number, afterEmail: string | null): Promise<Suppression[]> {
    // Keyset pagination on the email primary key: stable, index-backed, and
    // O(1) per page regardless of offset (unlike LIMIT/OFFSET which re-scans).
    const base = db.select().from(suppression);
    const q = afterEmail
      ? base.where(gt(suppression.email, afterEmail))
      : base;
    return q.orderBy(suppression.email).limit(limit);
  }

  async countDomainBounces(domain: string): Promise<number> {
    const result = await db.select({ count: sql<number>`count(*)` })
      .from(suppression)
      .where(and(
        sql`${suppression.email} LIKE ${'%@' + domain}`,
        eq(suppression.reason, "bounce")
      ));
    return Number(result[0]?.count ?? 0);
  }
  
  async getSuppression(email: string): Promise<Suppression | undefined> {
    const [item] = await db.select().from(suppression).where(eq(suppression.email, email));
    return item;
  }

  async getSuppressedEmails(emails: string[]): Promise<Set<string>> {
    const suppressed = new Set<string>();
    if (emails.length === 0) return suppressed;
    // Dedupe + lowercase the probe list, then query in bounded chunks so a
    // 100k-contact campaign never builds a single giant IN list (postgres param
    // limit + memory). Suppression emails are stored lowercased.
    const unique = Array.from(new Set(emails.map(e => e.toLowerCase())));
    const CHUNK = 1000;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = await db.select({ email: suppression.email })
        .from(suppression)
        .where(inArray(suppression.email, chunk));
      for (const r of rows) {
        if (r.email) suppressed.add(r.email.toLowerCase());
      }
    }
    return suppressed;
  }
  
  async createSuppression(item: InsertSuppression): Promise<Suppression> {
    const [created] = await db.insert(suppression).values(item).returning();
    return created;
  }

  async suppressContact(opts: {
    contactId?: number;
    email: string;
    reason: string;
    source: string;
    brandId?: number | null;
    isGlobal?: boolean;
    contactStatus?: string;
  }): Promise<void> {
    const targetStatus = opts.contactStatus ?? "bounced";
    // Architect-corrected (B-AUDIT-2026-05-22 round 2): a try/catch around
    // INSERT inside a Postgres transaction does NOT make the tx usable
    // again — once a statement errors, the entire tx is aborted until
    // ROLLBACK/SAVEPOINT recovery. Catching the 23505 in JS then issuing
    // the next UPDATE inside the same tx would fail with
    // "current transaction is aborted, commands ignored until end of
    //  transaction block".
    // Use SQL-level conflict handling so the conflict never raises.
    await db.transaction(async (tx) => {
      await tx
        .insert(suppression)
        .values({
          email: opts.email,
          reason: opts.reason,
          source: opts.source,
          brandId: opts.brandId ?? null,
          isGlobal: opts.isGlobal ?? true,
        } as any)
        .onConflictDoNothing({ target: suppression.email });
      if (opts.contactId != null) {
        await tx.update(contacts).set({ status: targetStatus }).where(eq(contacts.id, opts.contactId));
      } else {
        await tx.update(contacts).set({ status: targetStatus }).where(eq(contacts.email, opts.email));
      }
    });
  }
  
  async deleteSuppression(email: string): Promise<void> {
    await db.delete(suppression).where(eq(suppression.email, email));
  }
  
  // Contact Brand Subscriptions (per-brand unsubscribe)
  async getContactBrandSubscription(contactId: number, brandId: number): Promise<ContactBrandSubscription | undefined> {
    const [item] = await db.select()
      .from(contactBrandSubscriptions)
      .where(and(
        eq(contactBrandSubscriptions.contactId, contactId),
        eq(contactBrandSubscriptions.brandId, brandId)
      ));
    return item;
  }
  
  // B-PROMO 2026-05-22: Promotions Feed persistence + filtered read.
  async recordPromotionSend(input: InsertPromotionSend): Promise<PromotionSend> {
    const [row] = await db.insert(promotionSends).values(input).returning();
    return row;
  }

  async getPromotionSend(id: number): Promise<PromotionSend | undefined> {
    const [row] = await db.select().from(promotionSends).where(eq(promotionSends.id, id));
    return row;
  }

  async getPromotionSends(opts: {
    brandId?: number;
    campaignId?: number;
    templateId?: number;
    recipientEmail?: string;
    sinceHours?: number;
    limit?: number;
    offset?: number;
  }): Promise<{ rows: PromotionSend[]; total: number }> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const conds: any[] = [];
    if (opts.brandId) conds.push(eq(promotionSends.brandId, opts.brandId));
    if (opts.campaignId) conds.push(eq(promotionSends.campaignId, opts.campaignId));
    if (opts.templateId) conds.push(eq(promotionSends.templateId, opts.templateId));
    if (opts.recipientEmail) conds.push(eq(promotionSends.recipientEmail, opts.recipientEmail.toLowerCase()));
    if (opts.sinceHours && opts.sinceHours > 0) {
      const cutoff = new Date(Date.now() - opts.sinceHours * 3600_000);
      conds.push(gte(promotionSends.sentAt, cutoff));
    }
    const whereClause = conds.length ? and(...conds) : undefined;

    const rowsQ = db.select().from(promotionSends)
      .orderBy(desc(promotionSends.sentAt))
      .limit(limit)
      .offset(offset);
    const countQ = db.select({ c: sql<number>`count(*)::int` }).from(promotionSends);

    const [rows, countRes] = await Promise.all([
      whereClause ? rowsQ.where(whereClause) : rowsQ,
      whereClause ? countQ.where(whereClause) : countQ,
    ]);
    return { rows, total: countRes[0]?.c ?? 0 };
  }

  // B-AUDIT-2026-05-22 (round 3): see IStorage docblock.
  async unsubscribeContactFromBrand(opts: { contactId: number; brandId: number; email: string; source?: string }): Promise<void> {
    const reason = opts.source ?? "One-Click Unsubscribe (RFC 8058)";
    await db.transaction(async (tx) => {
      // Mirror of setContactBrandSubscription, inlined here so both writes
      // share a single tx. UPSERT semantics via existence check + branch.
      const [existing] = await tx
        .select()
        .from(contactBrandSubscriptions)
        .where(and(
          eq(contactBrandSubscriptions.contactId, opts.contactId),
          eq(contactBrandSubscriptions.brandId, opts.brandId),
        ));
      const unsubscribedAt = new Date();
      if (existing) {
        await tx
          .update(contactBrandSubscriptions)
          .set({ status: "unsubscribed", unsubscribedAt, unsubscribeReason: reason })
          .where(and(
            eq(contactBrandSubscriptions.contactId, opts.contactId),
            eq(contactBrandSubscriptions.brandId, opts.brandId),
          ));
      } else {
        await tx
          .insert(contactBrandSubscriptions)
          .values({
            contactId: opts.contactId,
            brandId: opts.brandId,
            status: "unsubscribed",
            unsubscribedAt,
            unsubscribeReason: reason,
          });
      }
      // SQL-level conflict handling — JS try/catch on 23505 leaves the tx
      // aborted. See suppressContact for the full reasoning.
      await tx
        .insert(suppression)
        .values({
          email: opts.email,
          reason: "unsubscribed",
          source: reason,
          brandId: opts.brandId,
          isGlobal: false,
        } as any)
        .onConflictDoNothing({ target: suppression.email });
    });
  }

  async unsubscribeContactGlobally(opts: { contactId: number; email: string; source?: string }): Promise<void> {
    // Audit W4 (global-unsub atomicity + suppression): when an unsubscribe has no
    // brand context, the contact must be both marked unsubscribed AND added to the
    // global suppression list IN ONE TRANSACTION. Pre-fix the route only flipped
    // contacts.status='unsubscribed' with NO suppression row — so a send path that
    // checks suppression (not contact.status) would keep mailing them, and a crash
    // could leave status flipped without the user ever being recorded as opted out.
    const reason = opts.source ?? "One-Click Unsubscribe (RFC 8058) — global";
    await db.transaction(async (tx) => {
      await tx.update(contacts).set({ status: "unsubscribed" }).where(eq(contacts.id, opts.contactId));
      // SQL-level conflict handling — a JS try/catch on 23505 would leave the tx
      // aborted. Mirrors unsubscribeContactFromBrand / suppressContact.
      await tx
        .insert(suppression)
        .values({
          email: opts.email,
          reason: "unsubscribed",
          source: reason,
          isGlobal: true,
        } as any)
        .onConflictDoNothing({ target: suppression.email });
    });
  }

  async setContactBrandSubscription(
    contactId: number, 
    brandId: number, 
    status: "active" | "unsubscribed",
    reason?: string
  ): Promise<ContactBrandSubscription> {
    // Check if subscription record exists
    const existing = await this.getContactBrandSubscription(contactId, brandId);
    
    if (existing) {
      // Update existing record
      const [updated] = await db.update(contactBrandSubscriptions)
        .set({ 
          status, 
          unsubscribedAt: status === "unsubscribed" ? new Date() : null,
          unsubscribeReason: reason || null
        })
        .where(and(
          eq(contactBrandSubscriptions.contactId, contactId),
          eq(contactBrandSubscriptions.brandId, brandId)
        ))
        .returning();
      return updated;
    } else {
      // Create new record
      const [created] = await db.insert(contactBrandSubscriptions)
        .values({
          contactId,
          brandId,
          status,
          unsubscribedAt: status === "unsubscribed" ? new Date() : null,
          unsubscribeReason: reason || null
        })
        .returning();
      return created;
    }
  }
  
  async isContactUnsubscribedFromBrand(contactId: number, brandId: number): Promise<boolean> {
    const subscription = await this.getContactBrandSubscription(contactId, brandId);
    return subscription?.status === "unsubscribed";
  }
  
  async getContactBrandSubscriptions(contactId: number): Promise<ContactBrandSubscription[]> {
    return db.select()
      .from(contactBrandSubscriptions)
      .where(eq(contactBrandSubscriptions.contactId, contactId));
  }
  
  // Domain Suppression (block entire domains)
  async getDomainSuppressions(): Promise<DomainSuppression[]> {
    return db.select().from(domainSuppression).orderBy(desc(domainSuppression.createdAt));
  }
  
  async getDomainSuppression(domain: string): Promise<DomainSuppression | undefined> {
    const [item] = await db.select().from(domainSuppression).where(eq(domainSuppression.domain, domain.toLowerCase()));
    return item;
  }
  
  async createDomainSuppression(item: InsertDomainSuppression): Promise<DomainSuppression> {
    const [created] = await db.insert(domainSuppression).values({
      ...item,
      domain: item.domain.toLowerCase(),
    }).returning();
    return created;
  }
  
  async deleteDomainSuppression(domain: string): Promise<void> {
    await db.delete(domainSuppression).where(eq(domainSuppression.domain, domain.toLowerCase()));
  }
  
  async isEmailDomainSuppressed(email: string): Promise<boolean> {
    const domain = email.split("@")[1]?.toLowerCase();
    if (!domain) return false;
    const [item] = await db.select().from(domainSuppression).where(eq(domainSuppression.domain, domain));
    return !!item;
  }
  
  // Bounce Tracking (soft bounce escalation)
  async getBounceTracking(email: string): Promise<BounceTracking | undefined> {
    const [item] = await db.select().from(bounceTracking).where(eq(bounceTracking.email, email.toLowerCase()));
    return item;
  }
  
  async incrementSoftBounce(email: string, reason: string): Promise<BounceTracking> {
    // T-9.7 #2 (2026-05-07): atomic upsert. The previous read-modify-write
    // (getBounceTracking → if/else insert/update) lost increments under
    // concurrent webhook fan-in for the same address (Mailgun + SES retry
    // both deferring the same recipient in the same second). Worse, two
    // simultaneous INSERTs on the empty branch raced into a duplicate-key
    // violation that escaped to the webhook handler as a 500.
    //
    // Requires UNIQUE on bounce_tracking(email) — applied via
    // drizzle/migrations/manual_bounce_unique_20260507.sql + schema marker.
    const lowerEmail = email.toLowerCase();
    const result = await db.execute(sql`
      INSERT INTO bounce_tracking (email, consecutive_soft_bounces, last_bounce_at, last_bounce_reason)
      VALUES (${lowerEmail}, 1, NOW(), ${reason})
      ON CONFLICT (email) DO UPDATE
        SET consecutive_soft_bounces = bounce_tracking.consecutive_soft_bounces + 1,
            last_bounce_at = NOW(),
            last_bounce_reason = EXCLUDED.last_bounce_reason
      RETURNING
        id,
        email,
        consecutive_soft_bounces AS "consecutiveSoftBounces",
        last_bounce_at           AS "lastBounceAt",
        last_bounce_reason       AS "lastBounceReason",
        last_success_at          AS "lastSuccessAt",
        escalated_to_gsl         AS "escalatedToGsl",
        escalated_at             AS "escalatedAt"
    `);
    const row = (result as any).rows?.[0] ?? (Array.isArray(result) ? result[0] : undefined);
    return row as BounceTracking;
  }
  
  async resetBounceTracking(email: string): Promise<void> {
    const lowerEmail = email.toLowerCase();
    await db.update(bounceTracking)
      .set({
        consecutiveSoftBounces: 0,
        lastSuccessAt: new Date(),
      })
      .where(eq(bounceTracking.email, lowerEmail));
  }
  
  async escalateBounceToGsl(email: string): Promise<void> {
    const lowerEmail = email.toLowerCase();
    const tracking = await this.getBounceTracking(lowerEmail);
    
    if (tracking) {
      await db.update(bounceTracking)
        .set({
          escalatedToGsl: true,
          escalatedAt: new Date(),
        })
        .where(eq(bounceTracking.email, lowerEmail));
    }
    
    // Add to global suppression list
    await this.createSuppression({
      email: lowerEmail,
      reason: `Soft bounce escalation: ${tracking?.consecutiveSoftBounces || 0} consecutive failures`,
      source: "system:bounce_escalation",
    });
  }
  
  // API Keys
  async getApiKeys(): Promise<ApiKey[]> {
    return db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt));
  }
  
  async getApiKey(id: number): Promise<ApiKey | undefined> {
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.id, id));
    return key;
  }
  
  async getApiKeyByKey(key: string): Promise<ApiKey | undefined> {
    const [apiKey] = await db.select().from(apiKeys).where(eq(apiKeys.key, key));
    return apiKey;
  }
  
  async createApiKey(apiKey: InsertApiKey): Promise<ApiKey> {
    const key = `ms_${crypto.randomBytes(32).toString("hex")}`;
    const [created] = await db.insert(apiKeys).values({ ...apiKey, key } as any).returning();
    return created;
  }
  
  async deleteApiKey(id: number): Promise<void> {
    await db.delete(apiKeys).where(eq(apiKeys.id, id));
  }
  
  async updateApiKeyLastUsed(id: number): Promise<void> {
    await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, id));
  }
  
  // Warmup domains
  async getWarmupDomains(): Promise<SendingDomain[]> {
    return db.select().from(sendingDomains).orderBy(desc(sendingDomains.createdAt));
  }
  
  // Routing Rules
  async getRoutingRules(): Promise<RoutingRule[]> {
    return db.select().from(routingRules).orderBy(desc(routingRules.priority));
  }
  
  async getRoutingRule(id: number): Promise<RoutingRule | undefined> {
    const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, id));
    return rule;
  }
  
  async createRoutingRule(rule: InsertRoutingRule): Promise<RoutingRule> {
    const [created] = await db.insert(routingRules).values(rule as any).returning();
    return created;
  }
  
  async updateRoutingRule(id: number, data: Partial<RoutingRule>): Promise<RoutingRule | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<RoutingRule>;
    const [updated] = await db.update(routingRules)
      .set({ ...updateData, updatedAt: new Date() })
      .where(eq(routingRules.id, id))
      .returning();
    return updated;
  }
  
  async deleteRoutingRule(id: number): Promise<void> {
    await db.delete(routingRules).where(eq(routingRules.id, id));
  }
  
  // IP Pools
  async getIpPools(): Promise<IpPool[]> {
    return db.select().from(ipPools).orderBy(desc(ipPools.createdAt));
  }
  
  async getIpPool(id: number): Promise<IpPool | undefined> {
    const [pool] = await db.select().from(ipPools).where(eq(ipPools.id, id));
    return pool;
  }
  
  async createIpPool(pool: InsertIpPool): Promise<IpPool> {
    const [created] = await db.insert(ipPools).values(pool as any).returning();
    return created;
  }
  
  async updateIpPool(id: number, data: Partial<IpPool>): Promise<IpPool | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<IpPool>;
    const [updated] = await db.update(ipPools).set(updateData).where(eq(ipPools.id, id)).returning();
    return updated;
  }
  
  async deleteIpPool(id: number): Promise<void> {
    await db.delete(ipPools).where(eq(ipPools.id, id));
  }
  
  // Pool IPs (individual IPs with warmup tracking)
  async getPoolIps(nodeId?: number): Promise<PoolIp[]> {
    if (nodeId) {
      return db.select().from(poolIps).where(eq(poolIps.nodeId, nodeId)).orderBy(desc(poolIps.createdAt));
    }
    return db.select().from(poolIps).orderBy(desc(poolIps.createdAt));
  }
  
  async getPoolIp(id: number): Promise<PoolIp | undefined> {
    const [ip] = await db.select().from(poolIps).where(eq(poolIps.id, id));
    return ip;
  }
  
  async createPoolIp(ip: InsertPoolIp): Promise<PoolIp> {
    const [created] = await db.insert(poolIps).values(ip).returning();
    return created;
  }
  
  async updatePoolIp(id: number, data: Partial<PoolIp>): Promise<PoolIp | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<PoolIp>;
    const [updated] = await db.update(poolIps).set(updateData).where(eq(poolIps.id, id)).returning();
    return updated;
  }
  
  async deletePoolIp(id: number): Promise<void> {
    await db.delete(poolIps).where(eq(poolIps.id, id));
  }
  
  async incrementPoolIpSentToday(id: number): Promise<void> {
    await db.update(poolIps)
      .set({ sentToday: sql`${poolIps.sentToday} + 1` })
      .where(eq(poolIps.id, id));
  }
  
  async resetPoolIpDailyCounts(): Promise<void> {
    await db.update(poolIps).set({ sentToday: 0 });
  }
  
  async advancePoolIpWarmup(id: number): Promise<PoolIp | undefined> {
    const ip = await this.getPoolIp(id);
    if (!ip || ip.warmupStatus !== "warming") return ip;
    
    const newDay = ip.warmupDay + 1;
    const newLimit = getIpWarmupDailyLimit(newDay);
    const isReady = newDay >= 30;
    
    const [updated] = await db.update(poolIps)
      .set({
        warmupDay: newDay,
        dailyLimit: newLimit,
        warmupStatus: isReady ? "ready" : "warming",
      })
      .where(eq(poolIps.id, id))
      .returning();
    return updated;
  }
  
  // DMARC Mailboxes
  async getDmarcMailboxes(): Promise<DmarcMailbox[]> {
    return db.select().from(dmarcMailboxes).orderBy(desc(dmarcMailboxes.createdAt));
  }
  
  async getDmarcMailbox(id: number): Promise<DmarcMailbox | undefined> {
    const [mailbox] = await db.select().from(dmarcMailboxes).where(eq(dmarcMailboxes.id, id));
    return mailbox;
  }
  
  async createDmarcMailbox(mailbox: InsertDmarcMailbox): Promise<DmarcMailbox> {
    const [created] = await db.insert(dmarcMailboxes).values(mailbox).returning();
    return created;
  }
  
  async updateDmarcMailbox(id: number, data: Partial<DmarcMailbox>): Promise<DmarcMailbox | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<DmarcMailbox>;
    const [updated] = await db.update(dmarcMailboxes).set(updateData).where(eq(dmarcMailboxes.id, id)).returning();
    return updated;
  }
  
  async deleteDmarcMailbox(id: number): Promise<void> {
    await db.delete(dmarcMailboxes).where(eq(dmarcMailboxes.id, id));
  }
  
  // DMARC Reports
  async getDmarcReports(domain?: string): Promise<DmarcReport[]> {
    if (domain) {
      return db.select().from(dmarcReports).where(eq(dmarcReports.domain, domain)).orderBy(desc(dmarcReports.receivedAt));
    }
    return db.select().from(dmarcReports).orderBy(desc(dmarcReports.receivedAt));
  }
  
  async getDmarcReport(id: number): Promise<DmarcReport | undefined> {
    const [report] = await db.select().from(dmarcReports).where(eq(dmarcReports.id, id));
    return report;
  }
  
  async getDmarcReportByReportId(reportId: string): Promise<DmarcReport | undefined> {
    const [report] = await db.select().from(dmarcReports).where(eq(dmarcReports.reportId, reportId));
    return report;
  }
  
  async createDmarcReport(report: InsertDmarcReport): Promise<DmarcReport> {
    const [created] = await db.insert(dmarcReports).values(report).returning();
    return created;
  }
  
  // DMARC Source Stats
  async getDmarcSourceStats(reportId?: number): Promise<DmarcSourceStat[]> {
    if (reportId) {
      return db.select().from(dmarcSourceStats).where(eq(dmarcSourceStats.reportId, reportId));
    }
    return db.select().from(dmarcSourceStats);
  }
  
  async createDmarcSourceStat(stat: InsertDmarcSourceStat): Promise<DmarcSourceStat> {
    const [created] = await db.insert(dmarcSourceStats).values(stat).returning();
    return created;
  }
  
  // List Contacts
  async addContactToList(contactId: number, listId: number): Promise<void> {
    await db.insert(listContacts).values({ contactId, listId }).onConflictDoNothing();
    // Update list contact count
    await db.update(lists)
      .set({ 
        contactCount: sql`(SELECT COUNT(*) FROM list_contacts WHERE list_id = ${listId})` 
      })
      .where(eq(lists.id, listId));
  }
  
  async getContactsByListId(listId: number): Promise<Contact[]> {
    const result = await db
      .select({ contact: contacts })
      .from(listContacts)
      .innerJoin(contacts, eq(listContacts.contactId, contacts.id))
      .where(eq(listContacts.listId, listId));
    return result.map(r => r.contact);
  }
  
  // Segment Contacts
  async addContactToSegment(contactId: number, segmentId: number): Promise<void> {
    await db.insert(segmentContacts).values({ contactId, segmentId }).onConflictDoNothing();
    // Update segment estimated count
    await db.update(segments)
      .set({ 
        estimatedCount: sql`(SELECT COUNT(*) FROM segment_contacts WHERE segment_id = ${segmentId})` 
      })
      .where(eq(segments.id, segmentId));
  }
  
  async getSegmentContacts(segmentId: number): Promise<Contact[]> {
    const result = await db
      .select({ contact: contacts })
      .from(segmentContacts)
      .innerJoin(contacts, eq(segmentContacts.contactId, contacts.id))
      .where(eq(segmentContacts.segmentId, segmentId));
    return result.map(r => r.contact);
  }
  
  // Contact Imports (Batch Tracking)
  async getContactImports(brandId?: number): Promise<ContactImport[]> {
    if (brandId) {
      return db.select().from(contactImports)
        .where(eq(contactImports.brandId, brandId))
        .orderBy(desc(contactImports.createdAt));
    }
    return db.select().from(contactImports).orderBy(desc(contactImports.createdAt));
  }
  
  async getContactImport(id: number): Promise<ContactImport | undefined> {
    const [importRecord] = await db.select().from(contactImports).where(eq(contactImports.id, id));
    return importRecord;
  }
  
  async getContactImportByBatchId(batchId: string): Promise<ContactImport | undefined> {
    const [importRecord] = await db.select().from(contactImports).where(eq(contactImports.batchId, batchId));
    return importRecord;
  }
  
  async createContactImport(importData: InsertContactImport): Promise<ContactImport> {
    const [created] = await db.insert(contactImports).values(importData as any).returning();
    return created;
  }
  
  async updateContactImport(id: number, data: Partial<ContactImport>): Promise<ContactImport | undefined> {
    const [updated] = await db.update(contactImports).set(data).where(eq(contactImports.id, id)).returning();
    return updated;
  }
  
  // Check if email is globally suppressed (hard bounces, complaints, manual blocks)
  async isEmailGloballySuppressed(email: string): Promise<boolean> {
    const emailLower = email.toLowerCase();
    
    // Check email suppression list
    const emailSuppressed = await this.getSuppression(emailLower);
    if (emailSuppressed) return true;
    
    // Check domain suppression list
    const domainSuppressed = await this.isEmailDomainSuppressed(emailLower);
    if (domainSuppressed) return true;
    
    return false;
  }
  
  // HIGH-PERFORMANCE BATCH OPERATIONS FOR IMPORT
  // These methods reduce N+1 queries to single batch queries
  
  async batchCheckSuppressedEmails(emails: string[]): Promise<Set<string>> {
    if (emails.length === 0) return new Set();
    
    const emailsLower = emails.map(e => e.toLowerCase());
    const suppressedSet = new Set<string>();
    
    // Batch check email suppressions (single query)
    const suppressedEmails = await db.select({ email: suppression.email })
      .from(suppression)
      .where(inArray(suppression.email, emailsLower));
    
    for (const s of suppressedEmails) {
      suppressedSet.add(s.email.toLowerCase());
    }
    
    // Batch check domain suppressions
    const domains = Array.from(new Set(emailsLower.map(e => e.split('@')[1]).filter(Boolean)));
    if (domains.length > 0) {
      const suppressedDomains = await db.select({ domain: domainSuppression.domain })
        .from(domainSuppression)
        .where(inArray(domainSuppression.domain, domains));
      
      const suppressedDomainSet = new Set(suppressedDomains.map(d => d.domain.toLowerCase()));
      
      for (const email of emailsLower) {
        const domain = email.split('@')[1];
        if (domain && suppressedDomainSet.has(domain)) {
          suppressedSet.add(email);
        }
      }
    }
    
    return suppressedSet;
  }
  
  async batchGetContactsByEmails(emails: string[], brandId: number | null): Promise<Map<string, Contact>> {
    if (emails.length === 0) return new Map();
    
    const emailsLower = emails.map(e => e.toLowerCase());
    const contactMap = new Map<string, Contact>();
    
    // Check ALL brands since email is globally unique - prevents duplicate key errors
    // The brandId parameter is now only used for context, not filtering
    const existingContacts = await db.select().from(contacts)
      .where(inArray(contacts.email, emailsLower));
    
    for (const contact of existingContacts) {
      contactMap.set(contact.email.toLowerCase(), contact);
    }
    
    return contactMap;
  }
  
  // BRAND-AWARE BATCH UPSERT
  // - If brandId is provided: only matches contacts with SAME brandId (creates new for different brand)
  // - If brandId is null: only matches contacts with null brandId
  // - Updates preserve leadScore (not in update fields) per 2026 audit requirements
  async batchUpsertContacts(
    contactsData: InsertContact[], 
    brandId: number | null
  ): Promise<{ imported: number; updated: number; contactIds: number[] }> {
    if (contactsData.length === 0) {
      return { imported: 0, updated: 0, contactIds: [] };
    }

    return await db.transaction(async (tx) => {
      const emails = contactsData.map(c => c.email.toLowerCase());
      const existingMap = await this.batchGetContactsByEmails(emails, brandId);

      const toInsert: InsertContact[] = [];
      const toUpdate: { id: number; data: Partial<Contact> }[] = [];

      for (const contactData of contactsData) {
        const emailLower = contactData.email.toLowerCase();
        const existing = existingMap.get(emailLower);

        if (existing) {
          toUpdate.push({
            id: existing.id,
            data: {
              firstName: contactData.firstName || existing.firstName,
              lastName: contactData.lastName || existing.lastName,
              country: contactData.country || existing.country,
              timezone: contactData.timezone || existing.timezone,
              language: contactData.language || existing.language,
              sourceFile: contactData.sourceFile || existing.sourceFile,
              importBatchId: contactData.importBatchId,
              importedAt: contactData.importedAt,
              brandId: brandId !== null ? brandId : existing.brandId,
            }
          });
        } else {
          toInsert.push({ ...contactData, email: emailLower });
        }
      }

      const contactIds: number[] = [];

      const CHUNK_SIZE = 500;
      for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
        const chunk = toInsert.slice(i, i + CHUNK_SIZE);
        const inserted = await tx.insert(contacts).values(chunk).returning({ id: contacts.id });
        contactIds.push(...inserted.map(c => c.id));
      }

      for (let i = 0; i < toUpdate.length; i += 50) {
        const chunk = toUpdate.slice(i, i + 50);
        const results = await Promise.all(
          chunk.map(({ id, data }) =>
            tx.update(contacts).set(data).where(eq(contacts.id, id)).returning({ id: contacts.id })
          )
        );
        contactIds.push(...results.flat().map(c => c.id));
      }

      return { imported: toInsert.length, updated: toUpdate.length, contactIds };
    });
  }
  
  async batchAddContactsToList(contactIds: number[], listId: number): Promise<number> {
    if (contactIds.length === 0) return 0;
    
    // Get existing list memberships to avoid duplicates
    const existing = await db.select({ contactId: listContacts.contactId })
      .from(listContacts)
      .where(and(
        eq(listContacts.listId, listId),
        inArray(listContacts.contactId, contactIds)
      ));
    
    const existingSet = new Set(existing.map(e => e.contactId));
    const toInsert = contactIds.filter(id => !existingSet.has(id));
    
    if (toInsert.length === 0) return 0;
    
    // Batch insert
    const values = toInsert.map(contactId => ({ contactId, listId }));
    const CHUNK_SIZE = 500;
    let inserted = 0;
    
    for (let i = 0; i < values.length; i += CHUNK_SIZE) {
      const chunk = values.slice(i, i + CHUNK_SIZE);
      await db.insert(listContacts).values(chunk);
      inserted += chunk.length;
    }
    
    // Update the list's contact_count
    await db.update(lists)
      .set({ 
        contactCount: sql`(SELECT COUNT(*) FROM list_contacts WHERE list_id = ${listId})` 
      })
      .where(eq(lists.id, listId));
    
    return inserted;
  }
  
  async batchAddContactsToSegment(contactIds: number[], segmentId: number): Promise<number> {
    if (contactIds.length === 0) return 0;
    
    // Get existing segment memberships to avoid duplicates
    const existing = await db.select({ contactId: segmentContacts.contactId })
      .from(segmentContacts)
      .where(and(
        eq(segmentContacts.segmentId, segmentId),
        inArray(segmentContacts.contactId, contactIds)
      ));
    
    const existingSet = new Set(existing.map(e => e.contactId));
    const toInsert = contactIds.filter(id => !existingSet.has(id));
    
    if (toInsert.length === 0) return 0;
    
    // Batch insert
    const values = toInsert.map(contactId => ({ contactId, segmentId }));
    const CHUNK_SIZE = 500;
    let inserted = 0;
    
    for (let i = 0; i < values.length; i += CHUNK_SIZE) {
      const chunk = values.slice(i, i + CHUNK_SIZE);
      await db.insert(segmentContacts).values(chunk);
      inserted += chunk.length;
    }
    
    return inserted;
  }
  
  // Promotions
  async getPromotions(brandId?: number): Promise<Promotion[]> {
    if (brandId) {
      return db.select().from(promotions).where(eq(promotions.brandId, brandId)).orderBy(desc(promotions.createdAt));
    }
    return db.select().from(promotions).orderBy(desc(promotions.createdAt));
  }
  
  async getPromotion(id: number): Promise<Promotion | undefined> {
    const [promo] = await db.select().from(promotions).where(eq(promotions.id, id));
    return promo;
  }
  
  async getPromotionByExternalId(externalId: string): Promise<Promotion | undefined> {
    const [promo] = await db.select().from(promotions).where(eq(promotions.externalId, externalId));
    return promo;
  }
  
  async createPromotion(promotion: InsertPromotion): Promise<Promotion> {
    const [created] = await db.insert(promotions).values(promotion).returning();
    return created;
  }
  
  async updatePromotion(id: number, data: Partial<Promotion>): Promise<Promotion | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Promotion>;
    const [updated] = await db.update(promotions).set(updateData).where(eq(promotions.id, id)).returning();
    return updated;
  }
  
  async deletePromotion(id: number): Promise<void> {
    await db.delete(promotions).where(eq(promotions.id, id));
  }
  
  // Bonuses
  async getBonuses(contactId?: number): Promise<Bonus[]> {
    if (contactId) {
      return db.select().from(bonuses).where(eq(bonuses.contactId, contactId)).orderBy(desc(bonuses.createdAt));
    }
    return db.select().from(bonuses).orderBy(desc(bonuses.createdAt));
  }
  
  async getBonus(id: number): Promise<Bonus | undefined> {
    const [bonus] = await db.select().from(bonuses).where(eq(bonuses.id, id));
    return bonus;
  }
  
  async getBonusByExternalId(externalId: string): Promise<Bonus | undefined> {
    const [bonus] = await db.select().from(bonuses).where(eq(bonuses.externalId, externalId));
    return bonus;
  }
  
  async getBonusesByExternalUserId(externalUserId: string): Promise<Bonus[]> {
    return db.select().from(bonuses).where(eq(bonuses.externalUserId, externalUserId)).orderBy(desc(bonuses.createdAt));
  }
  
  async createBonus(bonus: InsertBonus): Promise<Bonus> {
    const [created] = await db.insert(bonuses).values(bonus).returning();
    return created;
  }
  
  async updateBonus(id: number, data: Partial<Bonus>): Promise<Bonus | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Bonus>;
    const [updated] = await db.update(bonuses).set(updateData).where(eq(bonuses.id, id)).returning();
    return updated;
  }
  
  async deleteBonus(id: number): Promise<void> {
    await db.delete(bonuses).where(eq(bonuses.id, id));
  }
  
  // Cashbacks
  async getCashbacks(contactId?: number): Promise<Cashback[]> {
    if (contactId) {
      return db.select().from(cashbacks).where(eq(cashbacks.contactId, contactId)).orderBy(desc(cashbacks.createdAt));
    }
    return db.select().from(cashbacks).orderBy(desc(cashbacks.createdAt));
  }
  
  async getCashback(id: number): Promise<Cashback | undefined> {
    const [cashback] = await db.select().from(cashbacks).where(eq(cashbacks.id, id));
    return cashback;
  }
  
  async getCashbackByExternalId(externalId: string): Promise<Cashback | undefined> {
    const [cashback] = await db.select().from(cashbacks).where(eq(cashbacks.externalId, externalId));
    return cashback;
  }
  
  async getCashbacksByExternalUserId(externalUserId: string): Promise<Cashback[]> {
    return db.select().from(cashbacks).where(eq(cashbacks.externalUserId, externalUserId)).orderBy(desc(cashbacks.createdAt));
  }
  
  async createCashback(cashback: InsertCashback): Promise<Cashback> {
    const [created] = await db.insert(cashbacks).values(cashback).returning();
    return created;
  }
  
  async updateCashback(id: number, data: Partial<Cashback>): Promise<Cashback | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Cashback>;
    const [updated] = await db.update(cashbacks).set(updateData).where(eq(cashbacks.id, id)).returning();
    return updated;
  }
  
  async deleteCashback(id: number): Promise<void> {
    await db.delete(cashbacks).where(eq(cashbacks.id, id));
  }
  
  // Weekly Brand Health
  async getWeeklyBrandHealth(brandId?: number, limit: number = 12): Promise<WeeklyBrandHealth[]> {
    if (brandId) {
      return db.select().from(weeklyBrandHealth)
        .where(eq(weeklyBrandHealth.brandId, brandId))
        .orderBy(desc(weeklyBrandHealth.weekStart))
        .limit(limit);
    }
    return db.select().from(weeklyBrandHealth)
      .orderBy(desc(weeklyBrandHealth.weekStart))
      .limit(limit);
  }
  
  async getWeeklyBrandHealthByWeek(brandId: number, weekStart: Date): Promise<WeeklyBrandHealth | undefined> {
    const [health] = await db.select().from(weeklyBrandHealth)
      .where(and(
        eq(weeklyBrandHealth.brandId, brandId),
        eq(weeklyBrandHealth.weekStart, weekStart)
      ));
    return health;
  }
  
  async createWeeklyBrandHealth(health: InsertWeeklyBrandHealth): Promise<WeeklyBrandHealth> {
    const [created] = await db.insert(weeklyBrandHealth).values(health).returning();
    return created;
  }
  
  async updateWeeklyBrandHealth(id: number, data: Partial<WeeklyBrandHealth>): Promise<WeeklyBrandHealth | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<WeeklyBrandHealth>;
    const [updated] = await db.update(weeklyBrandHealth).set(updateData).where(eq(weeklyBrandHealth.id, id)).returning();
    return updated;
  }
  
  async calculateWeeklyHealth(brandId: number, weekStart: Date): Promise<InsertWeeklyBrandHealth> {
    // Half-open window [weekStart, weekEndExclusive) — avoids the
    // microsecond-precision gap of `<= 23:59:59.999` filters that drop
    // events landing in (.999000, .999999]. weekEnd kept for the return
    // payload (consumers expect inclusive end).
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);
    const weekEndExclusive = new Date(weekStart);
    weekEndExclusive.setDate(weekEndExclusive.getDate() + 7);
    weekEndExclusive.setHours(0, 0, 0, 0);

    const VIP_THRESHOLD = 288;
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    
    const allContacts = await db.select().from(contacts).where(eq(contacts.brandId, brandId));
    
    let newRegistrations = 0;
    let ftdCount = 0;
    let totalDeposits = 0;
    let totalBonuses = 0;
    let totalCashback = 0;
    let newVips = 0;
    let newBonusHunters = 0;
    let atRiskVips = 0;
    let churnedContacts = 0;
    
    // Schema-drift fix (2026-05-07): contacts table has no `ftdDate`,
    // `updatedAt`, or `lastOpenedAt` columns. Use the actual columns
    // (`ftdTriggeredAt`, `lastInteractionAt`) and query the events table
    // for unsubscribe-within-week (formerly an `updatedAt` heuristic that
    // silently evaluated to undefined → churnedContacts always 0).
    for (const contact of allContacts) {
      const createdAt = contact.createdAt ? new Date(contact.createdAt) : null;
      const ftdDate = contact.ftdTriggeredAt ? new Date(contact.ftdTriggeredAt) : null;
      const lastOpenedAt = contact.lastInteractionAt ? new Date(contact.lastInteractionAt) : null;

      const isInWeek = createdAt && createdAt >= weekStart && createdAt < weekEndExclusive;

      if (isInWeek) {
        newRegistrations++;
        totalDeposits += parseFloat(contact.totalDeposited?.toString() || "0");
        totalBonuses += parseFloat(contact.totalBonuses?.toString() || "0");
        totalCashback += parseFloat(contact.totalCashback?.toString() || "0");

        if (parseFloat(contact.totalDeposited?.toString() || "0") >= VIP_THRESHOLD) {
          newVips++;
        }
        if (contact.financialSegment === "BonusHunter") {
          newBonusHunters++;
        }
      }

      if (ftdDate && ftdDate >= weekStart && ftdDate < weekEndExclusive) {
        ftdCount++;
      }

      if (contact.financialSegment === "VIP" && (!lastOpenedAt || lastOpenedAt < sevenDaysAgo)) {
        atRiskVips++;
      }
    }

    // Churn: count contacts whose status is currently 'unsubscribed' AND
    // who have ANY unsubscribe/complaint event in the week. (We don't
    // restrict to "most recent" because a contact's terminal event is
    // what matters for the weekly churn count, and DISTINCT c.id below
    // already prevents double-counting across multiple events.)
    // Replaces the prior `contact.updatedAt`-based filter that always
    // matched zero (column never existed → undefined < weekEnd → false).
    const churnRow = await db.execute<{ n: string }>(sql`
      SELECT COUNT(DISTINCT c.id) AS n
      FROM contacts c
      JOIN events e ON e.contact_id = c.id
      WHERE c.status = 'unsubscribed'
        AND e.event_type IN ('unsubscribed','complained')
        AND e.timestamp >= ${weekStart}
        AND e.timestamp < ${weekEndExclusive}
        AND c.brand_id = ${brandId}
    `);
    churnedContacts = Number((churnRow as any).rows?.[0]?.n ?? 0);

    // Schema-drift fix (2026-05-07, architect-corrected):
    // - send_queue has NO opened_at/clicked_at columns; opens/clicks live
    //   in `events` keyed by send_queue_id.
    // - Must scope to brand via send_queue.campaign_id → campaigns.brand_id
    //   (otherwise per-brand reports leak ALL brands' traffic).
    // - emails_sent uses COUNT(DISTINCT sq.id) and a separate query so it
    //   isn't multiplied by event-row fan-out from the LEFT JOIN.
    // - Half-open window [weekStart, weekEndExclusive) avoids the
    //   microsecond gap above 23:59:59.999.
    const sentCountRow = await db.execute<{ n: string }>(sql`
      SELECT COUNT(DISTINCT sq.id) AS n
      FROM send_queue sq
      JOIN campaigns c ON c.id = sq.campaign_id
      WHERE c.brand_id = ${brandId}
        AND sq.status IN ('sent','delivered')
        AND sq.sent_at >= ${weekStart}
        AND sq.sent_at < ${weekEndExclusive}
    `);
    const emailsSent = Number((sentCountRow as any).rows?.[0]?.n ?? 0);

    const engagementRow = await db.execute<{ opened: string; clicked: string }>(sql`
      SELECT
        COUNT(DISTINCT e.send_queue_id) FILTER (WHERE e.event_type = 'opened') AS opened,
        COUNT(DISTINCT e.send_queue_id) FILTER (WHERE e.event_type = 'clicked') AS clicked
      FROM events e
      WHERE e.event_type IN ('opened','clicked')
        AND e.timestamp >= ${weekStart}
        AND e.timestamp < ${weekEndExclusive}
        AND EXISTS (
          SELECT 1
          FROM send_queue sq2
          JOIN campaigns c2 ON c2.id = sq2.campaign_id
          WHERE sq2.id = e.send_queue_id
            AND c2.brand_id = ${brandId}
        )
    `);
    const emailsOpened = Number((engagementRow as any).rows?.[0]?.opened ?? 0);
    const emailsClicked = Number((engagementRow as any).rows?.[0]?.clicked ?? 0);
    
    const conversionRate = newRegistrations > 0 ? ((ftdCount / newRegistrations) * 100).toFixed(2) : "0.00";
    const netProfit = totalDeposits - totalBonuses - totalCashback;
    const openRate = emailsSent > 0 ? ((emailsOpened / emailsSent) * 100).toFixed(2) : "0.00";
    const clickRate = emailsSent > 0 ? ((emailsClicked / emailsSent) * 100).toFixed(2) : "0.00";
    
    return {
      brandId,
      weekStart,
      weekEnd,
      newRegistrations,
      ftdCount,
      conversionRate,
      totalDeposits: totalDeposits.toFixed(2),
      totalBonuses: totalBonuses.toFixed(2),
      totalCashback: totalCashback.toFixed(2),
      netProfit: netProfit.toFixed(2),
      newVips,
      newBonusHunters,
      atRiskVips,
      churnedContacts,
      emailsSent,
      emailsOpened,
      emailsClicked,
      openRate,
      clickRate,
    };
  }
  
  // VIP Retention Alerts
  async getVipRetentionAlerts(brandId?: number, status?: string): Promise<VipRetentionAlert[]> {
    let conditions = [];
    if (brandId) conditions.push(eq(vipRetentionAlerts.brandId, brandId));
    if (status) conditions.push(eq(vipRetentionAlerts.status, status));
    
    if (conditions.length > 0) {
      return db.select().from(vipRetentionAlerts)
        .where(and(...conditions))
        .orderBy(desc(vipRetentionAlerts.createdAt));
    }
    return db.select().from(vipRetentionAlerts).orderBy(desc(vipRetentionAlerts.createdAt));
  }
  
  async createVipRetentionAlert(alert: InsertVipRetentionAlert): Promise<VipRetentionAlert> {
    const [created] = await db.insert(vipRetentionAlerts).values(alert).returning();
    return created;
  }
  
  async updateVipRetentionAlert(id: number, data: Partial<VipRetentionAlert>): Promise<VipRetentionAlert | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<VipRetentionAlert>;
    const [updated] = await db.update(vipRetentionAlerts).set(updateData).where(eq(vipRetentionAlerts.id, id)).returning();
    return updated;
  }
  
  async checkVipForLargeBonusAlert(contactId: number, bonusAmount: number): Promise<VipRetentionAlert | null> {
    const LARGE_BONUS_THRESHOLD = 50;
    
    const [contact] = await db.select().from(contacts).where(eq(contacts.id, contactId));
    if (!contact || contact.financialSegment !== "VIP") return null;
    
    if (bonusAmount >= LARGE_BONUS_THRESHOLD) {
      const alert = await this.createVipRetentionAlert({
        contactId,
        brandId: contact.brandId,
        alertType: "large_bonus",
        triggerAmount: bonusAmount.toFixed(2),
        triggerReason: `VIP received bonus of $${bonusAmount.toFixed(2)} - loyalty check recommended`,
        status: "pending",
      });
      return alert;
    }
    return null;
  }
  
  // FTD Golden Hour Sequences
  async getFtdGoldenHourSequences(brandId?: number, status?: string): Promise<FtdGoldenHourSequence[]> {
    let conditions = [];
    if (brandId) conditions.push(eq(ftdGoldenHourSequences.brandId, brandId));
    if (status) conditions.push(eq(ftdGoldenHourSequences.status, status));
    
    if (conditions.length > 0) {
      return db.select().from(ftdGoldenHourSequences)
        .where(and(...conditions))
        .orderBy(desc(ftdGoldenHourSequences.createdAt));
    }
    return db.select().from(ftdGoldenHourSequences).orderBy(desc(ftdGoldenHourSequences.createdAt));
  }
  
  async getFtdGoldenHourSequence(id: number): Promise<FtdGoldenHourSequence | undefined> {
    const [seq] = await db.select().from(ftdGoldenHourSequences).where(eq(ftdGoldenHourSequences.id, id));
    return seq;
  }
  
  async createFtdGoldenHourSequence(sequence: InsertFtdGoldenHourSequence): Promise<FtdGoldenHourSequence> {
    const [created] = await db.insert(ftdGoldenHourSequences).values(sequence).returning();
    return created;
  }
  
  async updateFtdGoldenHourSequence(id: number, data: Partial<FtdGoldenHourSequence>): Promise<FtdGoldenHourSequence | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<FtdGoldenHourSequence>;
    const [updated] = await db.update(ftdGoldenHourSequences).set(updateData).where(eq(ftdGoldenHourSequences.id, id)).returning();
    return updated;
  }
  
  async enrollContactInGoldenHour(contactId: number, ftdDate: Date): Promise<FtdGoldenHourSequence> {
    const [contact] = await db.select().from(contacts).where(eq(contacts.id, contactId));
    
    const tomorrow = new Date(ftdDate);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(10, 0, 0, 0);
    
    return this.createFtdGoldenHourSequence({
      contactId,
      brandId: contact?.brandId || null,
      ftdDate,
      sequenceDay: 1,
      currentStep: "welcome",
      status: "active",
      nextEmailScheduledAt: tomorrow,
    });
  }
  
  // Escalation Lifecycle Engine
  async getEscalationLifecycles(brandId?: number): Promise<EscalationLifecycle[]> {
    if (brandId) {
      return db.select().from(escalationLifecycles)
        .where(eq(escalationLifecycles.brandId, brandId))
        .orderBy(desc(escalationLifecycles.createdAt));
    }
    return db.select().from(escalationLifecycles).orderBy(desc(escalationLifecycles.createdAt));
  }
  
  async getActiveEscalationLifecycle(contactId: number, lifecycleType: LifecycleType): Promise<EscalationLifecycle | undefined> {
    const [lifecycle] = await db.select().from(escalationLifecycles)
      .where(and(
        eq(escalationLifecycles.contactId, contactId),
        eq(escalationLifecycles.lifecycleType, lifecycleType),
        eq(escalationLifecycles.status, "active")
      ));
    return lifecycle;
  }
  
  async getActiveEscalationLifecycles(lifecycleType: LifecycleType, brandId?: number): Promise<EscalationLifecycle[]> {
    const conditions = [
      eq(escalationLifecycles.lifecycleType, lifecycleType),
      eq(escalationLifecycles.status, "active")
    ];
    if (brandId) conditions.push(eq(escalationLifecycles.brandId, brandId));
    
    return db.select().from(escalationLifecycles)
      .where(and(...conditions))
      .orderBy(desc(escalationLifecycles.createdAt));
  }
  
  async createEscalationLifecycle(data: InsertEscalationLifecycle): Promise<EscalationLifecycle> {
    // Audit W3: idempotent enrollment. The partial unique index
    // uq_escalation_active_contact_type guarantees one active lifecycle per
    // (contact, type); ON CONFLICT DO NOTHING makes a racing/duplicate enroll a
    // no-op instead of inserting a second active row. On conflict we re-fetch and
    // return the existing active lifecycle so callers always get a valid row.
    const [created] = await db.insert(escalationLifecycles)
      .values(data)
      .onConflictDoNothing({
        target: [escalationLifecycles.contactId, escalationLifecycles.lifecycleType],
        where: sql`status = 'active'`,
      })
      .returning();
    if (created) return created;
    const existing = await this.getActiveEscalationLifecycle(
      data.contactId,
      (data.lifecycleType ?? "no_deposit") as LifecycleType,
    );
    if (existing) return existing;
    // No active row yet a conflict still fired (e.g. a non-active row collision
    // that the partial index ignores) — fall back to a plain insert so the caller
    // never receives undefined.
    const [fallback] = await db.insert(escalationLifecycles).values(data).returning();
    return fallback;
  }
  
  async updateEscalationLifecycle(id: number, data: Partial<EscalationLifecycle>): Promise<EscalationLifecycle | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<EscalationLifecycle>;
    const [updated] = await db.update(escalationLifecycles).set(updateData)
      .where(eq(escalationLifecycles.id, id)).returning();
    return updated;
  }
  
  async getEscalationEmails(brandId?: number, lifecycleId?: number): Promise<EscalationEmail[]> {
    const conditions = [];
    if (brandId) conditions.push(eq(escalationEmails.brandId, brandId));
    if (lifecycleId) conditions.push(eq(escalationEmails.lifecycleId, lifecycleId));
    
    if (conditions.length > 0) {
      return db.select().from(escalationEmails)
        .where(and(...conditions))
        .orderBy(desc(escalationEmails.createdAt));
    }
    return db.select().from(escalationEmails).orderBy(desc(escalationEmails.createdAt));
  }
  
  async createEscalationEmail(data: InsertEscalationEmail): Promise<EscalationEmail> {
    const [created] = await db.insert(escalationEmails).values(data).returning();
    return created;
  }
  
  async updateEscalationEmail(id: number, data: Partial<EscalationEmail>): Promise<EscalationEmail | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<EscalationEmail>;
    const [updated] = await db.update(escalationEmails).set(updateData)
      .where(eq(escalationEmails.id, id)).returning();
    return updated;
  }
  
  // Contact Lifecycle Events (Golden Path Tracking)
  async getContactLifecycleEvents(brandId?: number, contactId?: number): Promise<ContactLifecycleEvent[]> {
    const conditions = [];
    if (brandId) conditions.push(eq(contactLifecycleEvents.brandId, brandId));
    if (contactId) conditions.push(eq(contactLifecycleEvents.contactId, contactId));
    
    if (conditions.length > 0) {
      return db.select().from(contactLifecycleEvents)
        .where(and(...conditions))
        .orderBy(desc(contactLifecycleEvents.createdAt));
    }
    return db.select().from(contactLifecycleEvents).orderBy(desc(contactLifecycleEvents.createdAt));
  }
  
  async createContactLifecycleEvent(data: InsertContactLifecycleEvent): Promise<ContactLifecycleEvent> {
    const [created] = await db.insert(contactLifecycleEvents).values(data).returning();
    return created;
  }
  
  async getGoldenPathFunnel(brandId?: number): Promise<{
    registrations: number;
    ftd: number;
    secondDeposit: number;
    thirdDeposit: number;
    vip: number;
    bonusHunters: number;
    conversionRates: {
      regToFtd: number;
      ftdToSecond: number;
      secondToThird: number;
      ftdToVip: number;
    };
  }> {
    const { contacts: allContacts } = await this.getContacts({ limit: 100000, brandId });
    const filtered = allContacts;
    
    const registrations = filtered.length;
    const ftdContacts = filtered.filter(c => parseFloat(String(c.depositCount || 0)) >= 1);
    const secondDepositContacts = filtered.filter(c => parseFloat(String(c.depositCount || 0)) >= 2);
    const thirdDepositContacts = filtered.filter(c => parseFloat(String(c.depositCount || 0)) >= 3);
    const vipContacts = filtered.filter(c => c.financialSegment === "VIP");
    const bonusHunterContacts = filtered.filter(c => c.financialSegment === "BonusHunter" || !c.promoEligible);
    
    const ftd = ftdContacts.length;
    const secondDeposit = secondDepositContacts.length;
    const thirdDeposit = thirdDepositContacts.length;
    const vip = vipContacts.length;
    const bonusHunters = bonusHunterContacts.length;
    
    return {
      registrations,
      ftd,
      secondDeposit,
      thirdDeposit,
      vip,
      bonusHunters,
      conversionRates: {
        regToFtd: registrations > 0 ? parseFloat(((ftd / registrations) * 100).toFixed(2)) : 0,
        ftdToSecond: ftd > 0 ? parseFloat(((secondDeposit / ftd) * 100).toFixed(2)) : 0,
        secondToThird: secondDeposit > 0 ? parseFloat(((thirdDeposit / secondDeposit) * 100).toFixed(2)) : 0,
        ftdToVip: ftd > 0 ? parseFloat(((vip / ftd) * 100).toFixed(2)) : 0,
      },
    };
  }
  // Delivery Test Runs & Results
  async getDeliveryTestRuns(limit: number = 30): Promise<DeliveryTestRun[]> {
    return db.select().from(deliveryTestRuns).orderBy(desc(deliveryTestRuns.createdAt)).limit(limit);
  }

  async getDeliveryTestRun(runId: string): Promise<DeliveryTestRun | undefined> {
    const [run] = await db.select().from(deliveryTestRuns).where(eq(deliveryTestRuns.runId, runId));
    return run;
  }

  async createDeliveryTestRun(run: InsertDeliveryTestRun): Promise<DeliveryTestRun> {
    const [created] = await db.insert(deliveryTestRuns).values(run).returning();
    return created;
  }

  async updateDeliveryTestRun(id: number, data: Partial<DeliveryTestRun>): Promise<DeliveryTestRun | undefined> {
    const [updated] = await db.update(deliveryTestRuns).set(data).where(eq(deliveryTestRuns.id, id)).returning();
    return updated;
  }

  async getDeliveryTestResults(runId: string): Promise<DeliveryTestResultRecord[]> {
    return db.select().from(deliveryTestResults).where(eq(deliveryTestResults.runId, runId)).orderBy(deliveryTestResults.nodeId);
  }

  async createDeliveryTestResult(result: InsertDeliveryTestResult): Promise<DeliveryTestResultRecord> {
    const [created] = await db.insert(deliveryTestResults).values(result).returning();
    return created;
  }

  async getNodeDeliveryHistory(nodeId: number, limit: number = 30): Promise<DeliveryTestResultRecord[]> {
    return db.select().from(deliveryTestResults).where(eq(deliveryTestResults.nodeId, nodeId)).orderBy(desc(deliveryTestResults.createdAt)).limit(limit);
  }

  // T-OVH-10: per-IP seed scoring writes + grouped 7d/30d aggregation in a single round-trip.
  async createNodeSeedScore(score: InsertNodeSeedScore): Promise<NodeSeedScore> {
    const [created] = await db.insert(nodeSeedScores).values(score).returning();
    return created;
  }

  async getOvhSeedScoreBatch(nodeIds: number[]): Promise<Map<number, {
    inbox7d: number; spam7d: number; notFound7d: number; failed7d: number; total7d: number;
    inbox30d: number; spam30d: number; notFound30d: number; failed30d: number; total30d: number;
    lastSweepAt: Date | null;
  }>> {
    const empty = new Map<number, ReturnType<DatabaseStorage["__seedScoreEmpty"]>>();
    if (nodeIds.length === 0) return empty as any;
    // Single grouped query keeps /api/v1/ovh/health O(1) regardless of fleet size.
    const rows = await db.execute(sql`
      SELECT
        node_id,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int                                                AS total7d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'  AND delivery_status = 'delivered_inbox')::int       AS inbox7d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'  AND delivery_status = 'delivered_spam')::int        AS spam7d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'  AND delivery_status = 'not_found')::int             AS notfound7d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'  AND smtp_send_success = false)::int                 AS failed7d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int                                               AS total30d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days' AND delivery_status = 'delivered_inbox')::int       AS inbox30d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days' AND delivery_status = 'delivered_spam')::int        AS spam30d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days' AND delivery_status = 'not_found')::int             AS notfound30d,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days' AND smtp_send_success = false)::int                 AS failed30d,
        MAX(created_at) AS last_sweep_at
      FROM node_seed_scores
      WHERE node_id IN (${sql.join(nodeIds.map(id => sql`${id}`), sql`, `)})
      GROUP BY node_id
    `);
    const out = new Map<number, any>();
    for (const r of (rows as any).rows ?? []) {
      out.set(Number(r.node_id), {
        inbox7d: Number(r.inbox7d), spam7d: Number(r.spam7d), notFound7d: Number(r.notfound7d),
        failed7d: Number(r.failed7d), total7d: Number(r.total7d),
        inbox30d: Number(r.inbox30d), spam30d: Number(r.spam30d), notFound30d: Number(r.notfound30d),
        failed30d: Number(r.failed30d), total30d: Number(r.total30d),
        lastSweepAt: r.last_sweep_at ? new Date(r.last_sweep_at) : null,
      });
    }
    return out;
  }
  // Internal helper purely for type-inference of the empty map shape.
  private __seedScoreEmpty() {
    return {
      inbox7d: 0, spam7d: 0, notFound7d: 0, failed7d: 0, total7d: 0,
      inbox30d: 0, spam30d: 0, notFound30d: 0, failed30d: 0, total30d: 0,
      lastSweepAt: null as Date | null,
    };
  }

  async resetStaleProcessingItems(cutoff: Date): Promise<number> {
    // Reap by LEASE AGE (processing_started_at), not created_at. Reaping by created_at
    // requeued legitimate long-running batches whose claim was recent but whose row was
    // inserted hours ago — causing duplicate sends. COALESCE handles legacy rows that
    // existed before the column was added (treat as stale immediately).
    const cutoffIso = cutoff.toISOString();
    const result = await db.execute(sql`
      UPDATE send_queue
      SET status = 'queued', attempts = COALESCE(attempts, 0) + 1, processing_started_at = NULL
      WHERE status = 'processing'
        AND sent_at IS NULL
        AND id IN (
          SELECT id FROM send_queue
          WHERE status = 'processing'
            AND sent_at IS NULL
            AND COALESCE(processing_started_at, created_at) < ${cutoffIso}
          ORDER BY COALESCE(processing_started_at, created_at) ASC
          LIMIT 100
          FOR UPDATE SKIP LOCKED
        )
    `);
    return (result as any).rowCount || 0;
  }

  async claimQueueItems(source: string, limit: number, respectSchedule: boolean = false): Promise<SendQueue[]> {
    const scheduleFilter = respectSchedule
      ? sql` AND (scheduled_send_time IS NULL OR scheduled_send_time <= NOW())`
      : sql``;
    // Wave C defense-in-depth — gate at claim time, not just at Brain ingest.
    // Architect review (2026-05-04) noted two gaps the route-level gate alone
    // couldn't close:
    //   (a) TOCTOU — operator pauses campaign between Brain's getCampaign()
    //       and createQueueItem(); row gets enqueued anyway.
    //   (b) In-flight drain — operator pauses a campaign that already has
    //       hundreds of queued rows; the route gate doesn't stop them.
    // Filtering at claim time (UPDATE...SET status='processing'...WHERE NOT
    // EXISTS non-sendable campaign) handles both: rows for paused/draft/
    // archived/etc. campaigns are LEFT in 'queued' state and become eligible
    // again automatically if the campaign is resumed. Status list mirrors
    // NON_SENDABLE_CAMPAIGN_STATES in routes.ts (kept in lock-step manually
    // because they live in different bundling layers).
    const result = await db.execute(sql`
      UPDATE send_queue
      SET status = 'processing', processing_started_at = NOW()
      WHERE id IN (
        SELECT sq.id FROM send_queue sq
        WHERE sq.source = ${source} AND sq.status = 'queued'
        ${scheduleFilter}
          AND NOT EXISTS (
            SELECT 1 FROM campaigns c
            WHERE c.id = sq.campaign_id
              AND c.status IN ('paused','draft','archived','completed','stopped','cancelled')
          )
        ORDER BY
          CASE
            WHEN sq.priority = 'immediate' THEN 0
            WHEN sq.priority = 'high' THEN 1
            WHEN sq.priority = 'normal' THEN 2
            ELSE 3
          END,
          sq.created_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `);
    const rawRows = (result as any).rows || [];
    return rawRows.map((r: any) => ({
      id: r.id,
      campaignId: r.campaign_id,
      contactId: r.contact_id,
      nodeId: r.node_id,
      sendingDomainId: r.sending_domain_id,
      status: r.status,
      priority: r.priority,
      scheduledSendTime: r.scheduled_send_time,
      error: r.error,
      sentAt: r.sent_at,
      deliveredAt: r.delivered_at,
      source: r.source,
      brainPayload: r.brain_payload,
      correlationId: r.correlation_id,
      providerMessageId: r.provider_message_id,
      providerName: r.provider_name,
      attempts: r.attempts,
      processingStartedAt: r.processing_started_at,
      createdAt: r.created_at,
    })) as SendQueue[];
  }

  async getSystemSetting(key: string): Promise<unknown | null> {
    const [row] = await db.select().from(systemSettings).where(eq(systemSettings.key, key)).limit(1);
    return row?.value ?? null;
  }

  async setSystemSetting(key: string, value: unknown): Promise<void> {
    await db.execute(sql`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (${key}, ${JSON.stringify(value)}::jsonb, NOW())
      ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify(value)}::jsonb, updated_at = NOW()
    `);
  }

  async saveIspThrottleStates(states: Array<{
    nodeIsp: string; hourlyCount: number; dailyCount: number;
    hourlyResetAt: number; dailyResetAt: number; lastSendAt: number;
    throttleEvents: number; backoffUntil: number; consecutiveThrottles: number;
    firstSendAt?: number;
  }>): Promise<void> {
    if (states.length === 0) return;
    for (const s of states) {
      const firstSendAt = s.firstSendAt ?? 0;
      await db.execute(sql`
        INSERT INTO isp_throttle_state (node_isp, hourly_count, daily_count, hourly_reset_at, daily_reset_at, last_send_at, throttle_events, backoff_until, consecutive_throttles, first_send_at, updated_at)
        VALUES (${s.nodeIsp}, ${s.hourlyCount}, ${s.dailyCount}, ${s.hourlyResetAt}, ${s.dailyResetAt}, ${s.lastSendAt}, ${s.throttleEvents}, ${s.backoffUntil}, ${s.consecutiveThrottles}, ${firstSendAt}, NOW())
        ON CONFLICT (node_isp) DO UPDATE SET
          hourly_count = ${s.hourlyCount}, daily_count = ${s.dailyCount},
          hourly_reset_at = ${s.hourlyResetAt}, daily_reset_at = ${s.dailyResetAt},
          last_send_at = ${s.lastSendAt}, throttle_events = ${s.throttleEvents},
          backoff_until = ${s.backoffUntil}, consecutive_throttles = ${s.consecutiveThrottles},
          -- G10: only update first_send_at if it's currently 0 (preserve original ramp start)
          first_send_at = CASE WHEN isp_throttle_state.first_send_at = 0 THEN ${firstSendAt} ELSE isp_throttle_state.first_send_at END,
          updated_at = NOW()
      `);
    }
  }

  async loadIspThrottleStates(): Promise<IspThrottleState[]> {
    return await db.select().from(ispThrottleState);
  }

  async purgeContactData(contactId: number): Promise<{
    eventsDeleted: number; queueDeleted: number; subscriptionsDeleted: number; contactDeleted: boolean;
  }> {
    const contact = await this.getContact(contactId);

    const result = await db.transaction(async (tx) => {
      // 2026-05-07 (DB integrity sweep, architect round 3): lock the
      // contact row with FOR UPDATE so any concurrent createQueueItem
      // (which now does FOR KEY SHARE in its EXISTS check) blocks here
      // until our purge tx commits — closing the orphan-creation race.
      // FOR UPDATE conflicts with FOR KEY SHARE per Postgres docs.
      await tx.execute(sql`SELECT id FROM contacts WHERE id = ${contactId} FOR UPDATE`);

      const eventsResult = await tx.delete(events).where(eq(events.contactId, contactId));
      const eventsDeleted = (eventsResult as any).rowCount || 0;

      const queueResult = await tx.delete(sendQueue).where(eq(sendQueue.contactId, contactId));
      const queueDeleted = (queueResult as any).rowCount || 0;

      const subsResult = await tx.delete(contactBrandSubscriptions).where(eq(contactBrandSubscriptions.contactId, contactId));
      const subscriptionsDeleted = (subsResult as any).rowCount || 0;

      // Audit W4 (GDPR erasure completeness): promotion_sends retains the full
      // rendered email (html_body/text_body/subject) + recipient_email/contact_id
      // — i.e. PII and message content. An Article 17 erasure that left these rows
      // behind would be incomplete. Purge by contact_id AND recipient_email so
      // rows written before contact_id was stamped are still removed. Done inside
      // the same tx + FOR UPDATE lock as the rest of the purge.
      if (contact) {
        await tx.delete(promotionSends).where(
          or(
            eq(promotionSends.contactId, contactId),
            eq(promotionSends.recipientEmail, contact.email.toLowerCase()),
          ),
        );
      } else {
        await tx.delete(promotionSends).where(eq(promotionSends.contactId, contactId));
      }

      const contactResult = await tx.delete(contacts).where(eq(contacts.id, contactId));
      const contactDeleted = ((contactResult as any).rowCount || 0) > 0;

      return { eventsDeleted, queueDeleted, subscriptionsDeleted, contactDeleted };
    });

    if (contact) {
      const suppressionExists = await this.getSuppression(contact.email);
      if (!suppressionExists) {
        await this.createSuppression({
          email: contact.email,
          reason: "gdpr_erasure",
          source: "gdpr_purge",
          isGlobal: true,
        });
      }
    }

    return result;
  }
}

export const storage = new DatabaseStorage();
