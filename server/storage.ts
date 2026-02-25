import { eq, desc, sql, and, gte, lte, gt, lt, or, isNull, ilike, inArray } from "drizzle-orm";
import { db } from "./db";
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
  domainSuppression, type DomainSuppression, type InsertDomainSuppression,
  bounceTracking, type BounceTracking, type InsertBounceTracking,
  apiKeys, type ApiKey, type InsertApiKey,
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
} from "@shared/schema";
import crypto from "crypto";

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
  getCampaignNodeStats(campaignId: number): Promise<{nodeId: number; nodeName: string; sent: number; opens: number; clicks: number; bounces: number; openRate: number; clickRate: number}[]>;
  createNode(node: InsertNode): Promise<Node>;
  updateNode(id: number, data: Partial<Node>): Promise<Node | undefined>;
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
  updateCampaignCheckpoint(id: number, lastProcessedId: number): Promise<void>;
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
  getContactByExternalUserId(externalUserId: string): Promise<Contact | undefined>;
  createContact(contact: InsertContact): Promise<Contact>;
  updateContact(id: number, data: Partial<Contact>): Promise<Contact | undefined>;
  deleteContact(id: number): Promise<void>;
  
  // Contact Analytics
  getLeaderboard(limit?: number, country?: string): Promise<Contact[]>;
  getContactHealthStats(): Promise<{ active: number; inactive: number; blacklisted: number; other: number }>;
  recordOpen(contactId: number, campaignId?: number): Promise<void>;
  recordClick(contactId: number, campaignId?: number): Promise<void>;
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
  createQueueItem(item: InsertSendQueue): Promise<SendQueue>;
  wasContactQueuedToday(campaignId: number, contactId: number): Promise<boolean>;
  updateQueueItem(id: number, data: Partial<SendQueue>): Promise<SendQueue | undefined>;
  deleteQueueItem(id: number): Promise<void>;
  
  // Events
  getEvents(type?: string, limit?: number): Promise<Event[]>;
  createEvent(event: InsertEvent): Promise<Event>;
  
  // Suppression
  getSuppressions(): Promise<Suppression[]>;
  countDomainBounces(domain: string): Promise<number>;
  getSuppression(email: string): Promise<Suppression | undefined>;
  createSuppression(suppression: InsertSuppression): Promise<Suppression>;
  deleteSuppression(email: string): Promise<void>;
  
  // Contact Brand Subscriptions (per-brand unsubscribe)
  getContactBrandSubscription(contactId: number, brandId: number): Promise<ContactBrandSubscription | undefined>;
  setContactBrandSubscription(contactId: number, brandId: number, status: "active" | "unsubscribed", reason?: string): Promise<ContactBrandSubscription>;
  isContactUnsubscribedFromBrand(contactId: number, brandId: number): Promise<boolean>;
  getContactBrandSubscriptions(contactId: number): Promise<ContactBrandSubscription[]>;
  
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
}

export class DatabaseStorage implements IStorage {
  // Dashboard
  async getDashboardStats(options?: {startDate?: Date; endDate?: Date; brandId?: number}): Promise<DashboardStats & {trends: {deliveryTrend: number; openTrend: number; bounceTrend: number; sentTrend: number}}> {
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
    const brandFilter = options?.brandId ? eq(sendQueue.brandId, options.brandId) : undefined;
    const eventBrandFilter = options?.brandId ? eq(events.campaignId, sql`(SELECT id FROM campaigns WHERE brand_id = ${options.brandId})`) : undefined;
    
    // Current period stats from send_queue (more reliable for sent counts)
    const currentPeriodConditions = [
      eq(sendQueue.status, "sent"),
      gte(sendQueue.sentAt, startDate),
      lte(sendQueue.sentAt, endDate),
    ];
    if (brandFilter) currentPeriodConditions.push(brandFilter);
    
    const previousPeriodConditions = [
      eq(sendQueue.status, "sent"),
      gte(sendQueue.sentAt, previousPeriodStart),
      lt(sendQueue.sentAt, startDate),
    ];
    if (brandFilter) previousPeriodConditions.push(brandFilter);
    
    // Event conditions for current period
    const currentEventConditions = (eventType: string) => {
      const conditions = [
        eq(events.eventType, eventType),
        gte(events.timestamp, startDate),
        lte(events.timestamp, endDate),
      ];
      return and(...conditions);
    };
    
    const previousEventConditions = (eventType: string) => {
      const conditions = [
        eq(events.eventType, eventType),
        gte(events.timestamp, previousPeriodStart),
        lt(events.timestamp, startDate),
      ];
      return and(...conditions);
    };
    
    // Today conditions
    const todayConditions = [eq(sendQueue.status, "sent"), gte(sendQueue.sentAt, today)];
    if (brandFilter) todayConditions.push(brandFilter);
    
    const [
      sentTodayResult,
      sentCurrentResult,
      sentPreviousResult,
      openCurrentResult,
      openPreviousResult,
      clickCurrentResult,
      bounceCurrentResult,
      bouncePreviousResult,
      complaintResult,
      activeCampaignsResult,
      activeNodesResult,
      warmingDomainsResult,
      queuedResult,
      suppressedResult,
    ] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...todayConditions)),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...currentPeriodConditions)),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(and(...previousPeriodConditions)),
      db.select({ count: sql<number>`count(*)` }).from(events).where(currentEventConditions("opened")),
      db.select({ count: sql<number>`count(*)` }).from(events).where(previousEventConditions("opened")),
      db.select({ count: sql<number>`count(*)` }).from(events).where(currentEventConditions("clicked")),
      db.select({ count: sql<number>`count(*)` }).from(events).where(currentEventConditions("bounced")),
      db.select({ count: sql<number>`count(*)` }).from(events).where(previousEventConditions("bounced")),
      db.select({ count: sql<number>`count(*)` }).from(events).where(currentEventConditions("complained")),
      db.select({ count: sql<number>`count(*)` }).from(campaigns).where(eq(campaigns.status, "sending")),
      db.select({ count: sql<number>`count(*)` }).from(nodes).where(eq(nodes.status, "active")),
      db.select({ count: sql<number>`count(*)` }).from(sendingDomains).where(eq(sendingDomains.warmupStatus, "warming")),
      db.select({ count: sql<number>`count(*)` }).from(sendQueue).where(eq(sendQueue.status, "queued")),
      db.select({ count: sql<number>`count(*)` }).from(suppression),
    ]);
    
    const sentCurrent = Number(sentCurrentResult[0]?.count) || 0;
    const sentPrevious = Number(sentPreviousResult[0]?.count) || 0;
    const openCurrent = Number(openCurrentResult[0]?.count) || 0;
    const openPrevious = Number(openPreviousResult[0]?.count) || 0;
    const bounceCurrent = Number(bounceCurrentResult[0]?.count) || 0;
    const bouncePrevious = Number(bouncePreviousResult[0]?.count) || 0;
    const clickCurrent = Number(clickCurrentResult[0]?.count) || 0;
    const complaints = Number(complaintResult[0]?.count) || 0;
    
    // Calculate rates - delivery rate = (sent - bounces) / sent
    const deliveredCurrent = Math.max(0, sentCurrent - bounceCurrent);
    const deliveredPrevious = Math.max(0, sentPrevious - bouncePrevious);
    
    const deliveryRate = sentCurrent > 0 ? Math.round((deliveredCurrent / sentCurrent) * 1000) / 10 : 0;
    const openRate = sentCurrent > 0 ? Math.round((openCurrent / sentCurrent) * 1000) / 10 : 0;
    const clickRate = sentCurrent > 0 ? Math.round((clickCurrent / sentCurrent) * 1000) / 10 : 0;
    const bounceRate = sentCurrent > 0 ? Math.round((bounceCurrent / sentCurrent) * 1000) / 10 : 0;
    const complaintRate = sentCurrent > 0 ? Math.round((complaints / sentCurrent) * 10000) / 100 : 0;
    
    // Previous period rates for trend calculation
    const prevDeliveryRate = sentPrevious > 0 ? Math.round((deliveredPrevious / sentPrevious) * 1000) / 10 : 0;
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
    
    return {
      emailsSentToday: Number(sentTodayResult[0]?.count) || 0,
      emailsSentThisWeek: sentCurrent,
      deliveryRate,
      openRate,
      clickRate,
      bounceRate,
      complaintRate,
      activeCampaigns: Number(activeCampaignsResult[0]?.count) || 0,
      activeNodes: Number(activeNodesResult[0]?.count) || 0,
      warmingDomains: Number(warmingDomainsResult[0]?.count) || 0,
      queuedEmails: Number(queuedResult[0]?.count) || 0,
      suppressedContacts: Number(suppressedResult[0]?.count) || 0,
      trends: {
        deliveryTrend,
        openTrend,
        bounceTrend,
        sentTrend,
      },
    };
  }
  
  async getDashboardTrends(): Promise<DashboardTrendData[]> {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const trends: DashboardTrendData[] = [];
    
    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      date.setHours(0, 0, 0, 0);
      
      const nextDate = new Date(date);
      nextDate.setDate(nextDate.getDate() + 1);
      
      const [sentResult, deliveredResult, openedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(
            eq(events.eventType, "sent"),
            gte(events.timestamp, date),
            lte(events.timestamp, nextDate)
          )),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(
            eq(events.eventType, "delivered"),
            gte(events.timestamp, date),
            lte(events.timestamp, nextDate)
          )),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(
            eq(events.eventType, "opened"),
            gte(events.timestamp, date),
            lte(events.timestamp, nextDate)
          )),
      ]);
      
      trends.push({
        date: days[date.getDay()],
        sent: Number(sentResult[0]?.count) || 0,
        delivered: Number(deliveredResult[0]?.count) || 0,
        opened: Number(openedResult[0]?.count) || 0,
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
    
    const [
      sentResult,
      deliveredResult,
      openedResult,
      clickedResult,
      bouncedResult,
      complainedResult,
      unsubscribedResult,
    ] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "sent"), brandCondition)),
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "delivered"), brandCondition)),
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "opened"), brandCondition)),
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "clicked"), brandCondition)),
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "bounced"), brandCondition)),
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "complained"), brandCondition)),
      db.select({ count: sql<number>`count(*)` }).from(events)
        .where(and(eq(events.eventType, "unsubscribed"), brandCondition)),
    ]);
    
    const sent = Number(sentResult[0]?.count) || 0;
    const delivered = Number(deliveredResult[0]?.count) || 0;
    const opened = Number(openedResult[0]?.count) || 0;
    const clicked = Number(clickedResult[0]?.count) || 0;
    const bounced = Number(bouncedResult[0]?.count) || 0;
    const complained = Number(complainedResult[0]?.count) || 0;
    const unsubscribed = Number(unsubscribedResult[0]?.count) || 0;
    
    return {
      sent,
      delivered,
      opened,
      clicked,
      bounced,
      complained,
      unsubscribed,
      deliveryRate: sent > 0 ? (delivered / sent) * 100 : 0,
      openRate: delivered > 0 ? (opened / delivered) * 100 : 0,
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
        dailyLimit: domain.dailyLimit || 0,
        deliveryRate: Math.round(deliveryRate * 10) / 10,
        bounceRate: Math.round(bounceRate * 100) / 100,
        complaintRate: Math.round(complaintRate * 1000) / 1000,
        lastChecked: domain.lastDnsCheck,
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
      
      const [sentResult, deliveredResult, openedResult, clickedResult, bouncedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "sent"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "delivered"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "opened"), baseCondition)),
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
      
      const [sentResult, deliveredResult, openedResult, clickedResult, bouncedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "sent"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "delivered"), baseCondition)),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.eventType, "opened"), baseCondition)),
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
    
    for (const campaign of allCampaigns) {
      const [sentResult, deliveredResult, openedResult, clickedResult, bouncedResult] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "sent"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "delivered"))),
        db.select({ count: sql<number>`count(*)` }).from(events)
          .where(and(eq(events.campaignId, campaign.id), eq(events.eventType, "opened"))),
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
    const allBrands = await db.select().from(brands);
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    
    const analytics: BrandAnalytics[] = [];
    
    for (const brand of allBrands) {
      const brandContacts = await db.select().from(contacts).where(eq(contacts.brandId, brand.id));
      
      const totalUsers = brandContacts.length;
      const leads = brandContacts.filter(c => c.financialSegment === 'Lead').length;
      const depositors = brandContacts.filter(c => c.financialSegment === 'Depositor').length;
      const vips = brandContacts.filter(c => c.financialSegment === 'VIP').length;
      const bonusHunters = brandContacts.filter(c => c.financialSegment === 'BonusHunter').length;
      const inactiveUsers = brandContacts.filter(c => (c.leadScore || 0) < 10).length;
      const atRiskVips = brandContacts.filter(c => 
        c.financialSegment === 'VIP' && 
        (!c.lastInteractionAt || new Date(c.lastInteractionAt) < sevenDaysAgo)
      ).length;
      
      const totalRevenue = brandContacts.reduce((sum, c) => sum + parseFloat(c.totalDeposited || '0'), 0);
      const totalBonuses = brandContacts.reduce((sum, c) => sum + parseFloat(c.totalBonuses || '0'), 0);
      const totalCashback = brandContacts.reduce((sum, c) => sum + parseFloat(c.totalCashback || '0'), 0);
      const ngr = totalRevenue - totalBonuses - totalCashback;
      const revenuePerUser = totalUsers > 0 ? totalRevenue / totalUsers : 0;
      const ngrPerUser = totalUsers > 0 ? ngr / totalUsers : 0;
      const conversionRate = totalUsers > 0 ? ((depositors + vips) / totalUsers) * 100 : 0;
      
      analytics.push({
        brandId: brand.id,
        brandName: brand.name,
        totalUsers,
        leads,
        depositors,
        vips,
        bonusHunters,
        inactiveUsers,
        atRiskVips,
        totalRevenue: totalRevenue.toFixed(2),
        totalBonuses: totalBonuses.toFixed(2),
        totalCashback: totalCashback.toFixed(2),
        netGamingRevenue: ngr.toFixed(2),
        revenuePerUser: revenuePerUser.toFixed(2),
        ngrPerUser: ngrPerUser.toFixed(2),
        conversionRate: conversionRate.toFixed(2),
      });
    }
    
    // Also include contacts without a brand (brandId = null)
    const unbrandedContacts = await db.select().from(contacts).where(sql`${contacts.brandId} IS NULL`);
    if (unbrandedContacts.length > 0) {
      const totalUsers = unbrandedContacts.length;
      const leads = unbrandedContacts.filter(c => c.financialSegment === 'Lead').length;
      const depositors = unbrandedContacts.filter(c => c.financialSegment === 'Depositor').length;
      const vips = unbrandedContacts.filter(c => c.financialSegment === 'VIP').length;
      const bonusHunters = unbrandedContacts.filter(c => c.financialSegment === 'BonusHunter').length;
      const inactiveUsers = unbrandedContacts.filter(c => (c.leadScore || 0) < 10).length;
      const atRiskVips = unbrandedContacts.filter(c => 
        c.financialSegment === 'VIP' && 
        (!c.lastInteractionAt || new Date(c.lastInteractionAt) < sevenDaysAgo)
      ).length;
      
      const totalRevenue = unbrandedContacts.reduce((sum, c) => sum + parseFloat(c.totalDeposited || '0'), 0);
      const totalBonuses = unbrandedContacts.reduce((sum, c) => sum + parseFloat(c.totalBonuses || '0'), 0);
      const totalCashback = unbrandedContacts.reduce((sum, c) => sum + parseFloat(c.totalCashback || '0'), 0);
      const ngr = totalRevenue - totalBonuses - totalCashback;
      const revenuePerUser = totalUsers > 0 ? totalRevenue / totalUsers : 0;
      const ngrPerUser = totalUsers > 0 ? ngr / totalUsers : 0;
      const conversionRate = totalUsers > 0 ? ((depositors + vips) / totalUsers) * 100 : 0;
      
      analytics.unshift({
        brandId: 0,
        brandName: 'Unassigned',
        totalUsers,
        leads,
        depositors,
        vips,
        bonusHunters,
        inactiveUsers,
        atRiskVips,
        totalRevenue: totalRevenue.toFixed(2),
        totalBonuses: totalBonuses.toFixed(2),
        totalCashback: totalCashback.toFixed(2),
        netGamingRevenue: ngr.toFixed(2),
        revenuePerUser: revenuePerUser.toFixed(2),
        ngrPerUser: ngrPerUser.toFixed(2),
        conversionRate: conversionRate.toFixed(2),
      });
    }
    
    return analytics;
  }
  
  async getAtRiskContacts(brandId?: number): Promise<{ atRiskVips: Contact[]; inactiveContacts: Contact[]; lowConversionBrands: BrandAnalytics[] }> {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    
    // Get all contacts, optionally filtered by brand
    let allContacts: Contact[];
    if (brandId !== undefined) {
      allContacts = brandId === 0 
        ? await db.select().from(contacts).where(sql`${contacts.brandId} IS NULL`)
        : await db.select().from(contacts).where(eq(contacts.brandId, brandId));
    } else {
      allContacts = await db.select().from(contacts);
    }
    
    // At-risk VIPs: VIP contacts with no interaction in 7 days
    const atRiskVips = allContacts.filter(c => 
      c.financialSegment === 'VIP' && 
      (!c.lastInteractionAt || new Date(c.lastInteractionAt) < sevenDaysAgo)
    );
    
    // Inactive contacts: Lead score < 10 (per audit guidelines)
    const inactiveContacts = allContacts.filter(c => (c.leadScore || 0) < 10);
    
    // Get brand analytics and find low conversion brands (< 0.5% conversion rate)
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
        WHERE status = 'sent' AND node_id IS NOT NULL ${sendQueueDateFilter}
        GROUP BY node_id
      ) sq ON n.id = sq.node_id
      LEFT JOIN (
        SELECT 
          node_id,
          SUM(CASE WHEN event_type = 'opened' THEN 1 ELSE 0 END) as open_count,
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
  
  async getCampaignNodeStats(campaignId: number): Promise<{nodeId: number; nodeName: string; sent: number; opens: number; clicks: number; bounces: number; openRate: number; clickRate: number}[]> {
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
        WHERE status = 'sent' AND node_id IS NOT NULL AND campaign_id = ${campaignId}
        GROUP BY node_id
      ) sq ON n.id = sq.node_id
      LEFT JOIN (
        SELECT 
          node_id,
          SUM(CASE WHEN event_type = 'opened' THEN 1 ELSE 0 END) as open_count,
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
  
  async createNode(node: InsertNode): Promise<Node> {
    const [created] = await db.insert(nodes).values(node).returning();
    return created;
  }
  
  async updateNode(id: number, data: Partial<Node>): Promise<Node | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<Node>;
    const [updated] = await db.update(nodes).set(updateData).where(eq(nodes.id, id)).returning();
    return updated;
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
    const [updated] = await db.update(sendingDomains).set(updateData).where(eq(sendingDomains.id, id)).returning();
    return updated;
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
    const [created] = await db.insert(campaigns).values(campaign).returning();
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
    const [updated] = await db.update(campaigns).set(cleanData).where(eq(campaigns.id, id)).returning();
    return updated;
  }
  
  async updateCampaignCheckpoint(id: number, lastProcessedId: number): Promise<void> {
    await db.update(campaigns).set({
      lastProcessedId,
      checkpointUpdatedAt: new Date(),
    }).where(eq(campaigns.id, id));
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
    const [created] = await db.insert(templates).values(template).returning();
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
    await db.delete(contacts).where(eq(contacts.id, id));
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
    const allContacts = await db.select({ status: contacts.status }).from(contacts);
    let active = 0, inactive = 0, blacklisted = 0, other = 0;
    for (const c of allContacts) {
      if (c.status === "active") active++;
      else if (c.status === "inactive") inactive++;
      else if (c.status === "blacklisted") blacklisted++;
      else other++;
    }
    return { active, inactive, blacklisted, other };
  }
  
  async recordOpen(contactId: number, campaignId?: number): Promise<void> {
    const contact = await this.getContact(contactId);
    
    if (contact) {
      await db.update(contacts).set({
        leadScore: (contact.leadScore || 0) + 5,
        lastInteractionAt: new Date(),
      }).where(eq(contacts.id, contactId));
    }
    
    let nodeId: number | undefined;
    let validCampaignId: number | undefined;
    if (campaignId) {
      const [queueItem] = await db.select({ nodeId: sendQueue.nodeId })
        .from(sendQueue)
        .where(and(
          eq(sendQueue.contactId, contactId),
          eq(sendQueue.campaignId, campaignId)
        ))
        .limit(1);
      nodeId = queueItem?.nodeId ?? undefined;
      
      const campaign = await this.getCampaign(campaignId);
      if (campaign) {
        validCampaignId = campaignId;
        await db.update(campaigns).set({
          openCount: (campaign.openCount || 0) + 1,
        }).where(eq(campaigns.id, campaignId));
      }
    }
    
    try {
      await db.insert(events).values({
        eventType: "opened",
        contactId: contact ? contactId : undefined,
        campaignId: validCampaignId,
        nodeId,
      });
    } catch (err: any) {
      if (err?.code === '23503') {
        await db.insert(events).values({
          eventType: "opened",
          nodeId,
        });
      } else {
        throw err;
      }
    }
  }
  
  async recordClick(contactId: number, campaignId?: number): Promise<void> {
    const contact = await this.getContact(contactId);
    
    if (contact) {
      await db.update(contacts).set({
        leadScore: (contact.leadScore || 0) + 15,
        lastInteractionAt: new Date(),
      }).where(eq(contacts.id, contactId));
    }
    
    let nodeId: number | undefined;
    let validCampaignId: number | undefined;
    if (campaignId) {
      const [queueItem] = await db.select({ nodeId: sendQueue.nodeId })
        .from(sendQueue)
        .where(and(
          eq(sendQueue.contactId, contactId),
          eq(sendQueue.campaignId, campaignId)
        ))
        .limit(1);
      nodeId = queueItem?.nodeId ?? undefined;
      
      const campaign = await this.getCampaign(campaignId);
      if (campaign) {
        validCampaignId = campaignId;
        await db.update(campaigns).set({
          clickCount: (campaign.clickCount || 0) + 1,
        }).where(eq(campaigns.id, campaignId));
      }
    }
    
    try {
      await db.insert(events).values({
        eventType: "clicked",
        contactId: contact ? contactId : undefined,
        campaignId: validCampaignId,
        nodeId,
      });
    } catch (err: any) {
      if (err?.code === '23503') {
        await db.insert(events).values({
          eventType: "clicked",
          nodeId,
        });
      } else {
        throw err;
      }
    }
  }
  
  async applyWeeklyDecay(): Promise<number> {
    const result = await db.update(contacts)
      .set({ leadScore: sql`GREATEST(0, ${contacts.leadScore} - 1)` })
      .where(gt(contacts.leadScore, 0))
      .returning({ id: contacts.id });
    return result.length;
  }
  
  async markInactiveContacts(daysThreshold: number = 90): Promise<number> {
    const thresholdDate = new Date();
    thresholdDate.setDate(thresholdDate.getDate() - daysThreshold);
    
    const result = await db.update(contacts)
      .set({ status: "inactive" })
      .where(and(
        eq(contacts.status, "active"),
        or(
          and(
            isNull(contacts.lastInteractionAt),
            lt(contacts.createdAt, thresholdDate)
          ),
          and(
            sql`${contacts.lastInteractionAt} IS NOT NULL`,
            lt(contacts.lastInteractionAt, thresholdDate)
          )
        )
      ))
      .returning({ id: contacts.id });
    return result.length;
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
    const [created] = await db.insert(segments).values(segment).returning();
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
  
  async createQueueItem(item: InsertSendQueue): Promise<SendQueue> {
    const contactIdStr = item.contactId != null ? String(item.contactId) : null;
    const result = await db.execute(sql`
      INSERT INTO send_queue (campaign_id, contact_id, node_id, sending_domain_id, status, priority, scheduled_send_time, source, correlation_id, brain_payload)
      VALUES (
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
      )
      RETURNING *
    `);
    return result.rows[0] as unknown as SendQueue;
  }
  
  async wasContactQueuedToday(campaignId: number, contactId: number): Promise<boolean> {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    
    const result = await db.select({ count: sql<number>`count(*)` })
      .from(sendQueue)
      .where(and(
        eq(sendQueue.campaignId, campaignId),
        eq(sendQueue.contactId, contactId),
        gte(sendQueue.createdAt, startOfDay)
      ));
    return Number(result[0]?.count ?? 0) > 0;
  }
  
  async updateQueueItem(id: number, data: Partial<SendQueue>): Promise<SendQueue | undefined> {
    const { id: _id, createdAt, ...updateData } = data as Partial<SendQueue>;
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
  
  async createSuppression(item: InsertSuppression): Promise<Suppression> {
    const [created] = await db.insert(suppression).values(item).returning();
    return created;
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
    const lowerEmail = email.toLowerCase();
    const existing = await this.getBounceTracking(lowerEmail);
    
    if (existing) {
      const newCount = (existing.consecutiveSoftBounces || 0) + 1;
      const [updated] = await db.update(bounceTracking)
        .set({
          consecutiveSoftBounces: newCount,
          lastBounceAt: new Date(),
          lastBounceReason: reason,
        })
        .where(eq(bounceTracking.email, lowerEmail))
        .returning();
      return updated;
    } else {
      const [created] = await db.insert(bounceTracking).values({
        email: lowerEmail,
        consecutiveSoftBounces: 1,
        lastBounceAt: new Date(),
        lastBounceReason: reason,
      }).returning();
      return created;
    }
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
    const [created] = await db.insert(apiKeys).values({ ...apiKey, key }).returning();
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
    const [created] = await db.insert(routingRules).values(rule).returning();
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
    const [created] = await db.insert(ipPools).values(pool).returning();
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
    const [created] = await db.insert(contactImports).values(importData).returning();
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
    
    // Get existing contacts in a single query (brand-scoped)
    const emails = contactsData.map(c => c.email.toLowerCase());
    const existingMap = await this.batchGetContactsByEmails(emails, brandId);
    
    const toInsert: InsertContact[] = [];
    const toUpdate: { id: number; data: Partial<Contact> }[] = [];
    
    for (const contactData of contactsData) {
      const emailLower = contactData.email.toLowerCase();
      const existing = existingMap.get(emailLower);
      
      if (existing) {
        // Update existing contact (also update brandId if importing to a new brand)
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
            // Update brandId if provided (allows moving contacts between brands)
            brandId: brandId !== null ? brandId : existing.brandId,
          }
        });
      } else {
        toInsert.push({ ...contactData, email: emailLower });
      }
    }
    
    const contactIds: number[] = [];
    
    // Batch insert new contacts (chunks of 500 for safety)
    const CHUNK_SIZE = 500;
    for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
      const chunk = toInsert.slice(i, i + CHUNK_SIZE);
      const inserted = await db.insert(contacts).values(chunk).returning({ id: contacts.id });
      contactIds.push(...inserted.map(c => c.id));
    }
    
    // Batch update existing contacts (use Promise.all for parallel updates)
    const updatePromises = toUpdate.map(({ id, data }) => 
      db.update(contacts).set(data).where(eq(contacts.id, id)).returning({ id: contacts.id })
    );
    
    // Process updates in chunks to avoid overwhelming the database
    for (let i = 0; i < updatePromises.length; i += 50) {
      const chunk = updatePromises.slice(i, i + 50);
      const results = await Promise.all(chunk);
      contactIds.push(...results.flat().map(c => c.id));
    }
    
    return {
      imported: toInsert.length,
      updated: toUpdate.length,
      contactIds
    };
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
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);
    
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
    
    for (const contact of allContacts) {
      const createdAt = contact.createdAt ? new Date(contact.createdAt) : null;
      const ftdDate = contact.ftdDate ? new Date(contact.ftdDate) : null;
      const updatedAt = contact.updatedAt ? new Date(contact.updatedAt) : null;
      const lastOpenedAt = contact.lastOpenedAt ? new Date(contact.lastOpenedAt) : null;
      
      const isInWeek = createdAt && createdAt >= weekStart && createdAt <= weekEnd;
      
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
      
      if (ftdDate && ftdDate >= weekStart && ftdDate <= weekEnd) {
        ftdCount++;
      }
      
      if (contact.financialSegment === "VIP" && (!lastOpenedAt || lastOpenedAt < sevenDaysAgo)) {
        atRiskVips++;
      }
      
      if (contact.status === "unsubscribed" && updatedAt && updatedAt >= weekStart && updatedAt <= weekEnd) {
        churnedContacts++;
      }
    }
    
    const queueItems = await db.select().from(sendQueue);
    let emailsSent = 0;
    let emailsOpened = 0;
    let emailsClicked = 0;
    
    for (const item of queueItems) {
      const sentAt = item.sentAt ? new Date(item.sentAt) : null;
      if (item.status === "sent" && sentAt && sentAt >= weekStart && sentAt <= weekEnd) {
        emailsSent++;
        if (item.openedAt) emailsOpened++;
        if (item.clickedAt) emailsClicked++;
      }
    }
    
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
    const [created] = await db.insert(escalationLifecycles).values(data).returning();
    return created;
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
    const allContacts = await this.getContacts();
    const filtered = brandId ? allContacts.filter(c => c.brandId === brandId) : allContacts;
    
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
}

export const storage = new DatabaseStorage();
