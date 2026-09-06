import { db } from "../db";
import { contacts, segments, type SegmentRule, type SegmentDefinition } from "@shared/schema";
import { sql, and, or, eq, ne, gt, lt, gte, lte, like, isNull, isNotNull, inArray, notInArray, SQL } from "drizzle-orm";

type ContactRow = typeof contacts.$inferSelect;

export class DynamicSegmentResolver {
  
  private buildCondition(rule: SegmentRule): SQL | null {
    const { field, operator, value } = rule;
    
    const columnMap: Record<string, any> = {
      email: contacts.email,
      firstName: contacts.firstName,
      lastName: contacts.lastName,
      country: contacts.country,
      timezone: contacts.timezone,
      status: contacts.status,
      financialSegment: contacts.financialSegment,
      totalDeposited: contacts.totalDeposited,
      totalBonuses: contacts.totalBonuses,
      totalCashback: contacts.totalCashback,
      netGamingRevenue: contacts.netGamingRevenue,
      depositCount: contacts.depositCount,
      promoEligible: contacts.promoEligible,
      brandId: contacts.brandId,
      createdAt: contacts.createdAt,
      lastLoginAt: contacts.lastLoginAt,
      lastInteractionAt: contacts.lastInteractionAt,
      externalUserId: contacts.externalUserId,
      affiliateId: contacts.affiliateId,
      marketingStatus: contacts.marketingStatus,
      leadScore: contacts.leadScore,
    };

    const column = columnMap[field];
    if (!column) {
      console.warn(`[segment-resolver] Unknown field: ${field}`);
      return null;
    }

    switch (operator) {
      case "equals":
      case "eq":
        return eq(column, value as any);
      case "not_equals":
      case "ne":
      case "neq":
        return ne(column, value as any);
      case "greater_than":
      case "gt":
        return gt(column, value as any);
      case "less_than":
      case "lt":
        return lt(column, value as any);
      case "greater_than_or_equals":
      case "gte":
        return gte(column, value as any);
      case "less_than_or_equals":
      case "lte":
        return lte(column, value as any);
      case "contains":
        return like(column, `%${value}%`);
      case "not_contains":
        return sql`${column} NOT LIKE ${`%${value}%`}`;
      case "starts_with":
        return like(column, `${value}%`);
      case "ends_with":
        return like(column, `%${value}`);
      case "is_null":
        return isNull(column);
      case "is_not_null":
        return isNotNull(column);
      case "in_list":
        if (Array.isArray(value)) {
          return inArray(column, value as any[]);
        }
        return null;
      case "not_in_list":
        if (Array.isArray(value)) {
          return notInArray(column, value as any[]);
        }
        return null;
      case "days_ago_greater":
        const daysAgoGt = new Date();
        daysAgoGt.setDate(daysAgoGt.getDate() - (value as number));
        return lt(column, daysAgoGt);
      case "days_ago_less":
        const daysAgoLt = new Date();
        daysAgoLt.setDate(daysAgoLt.getDate() - (value as number));
        return gt(column, daysAgoLt);
      default:
        console.warn(`[segment-resolver] Unknown operator: ${operator}`);
        return null;
    }
  }

  async resolveSegment(segmentId: number, brandId?: number): Promise<ContactRow[]> {
    const segment = await db.select().from(segments).where(eq(segments.id, segmentId)).limit(1);
    
    if (!segment.length) {
      console.error(`[segment-resolver] Segment not found: ${segmentId}`);
      return [];
    }

    const definition = segment[0].definitionJson as SegmentDefinition;
    
    if (!definition || !definition.rules || definition.rules.length === 0) {
      console.warn(`[segment-resolver] Segment ${segmentId} has no rules defined`);
      return [];
    }

    const conditions: SQL[] = definition.rules
      .map(rule => this.buildCondition(rule))
      .filter((c): c is SQL => c !== null);

    if (conditions.length === 0) {
      return [];
    }

    let whereClause: SQL;
    if (definition.logic === "OR") {
      whereClause = or(...conditions)!;
    } else {
      whereClause = and(...conditions)!;
    }

    if (brandId) {
      whereClause = and(whereClause, eq(contacts.brandId, brandId))!;
    } else if (segment[0].brandId) {
      whereClause = and(whereClause, eq(contacts.brandId, segment[0].brandId))!;
    }

    const results = await db.select().from(contacts).where(whereClause);
    
    console.log(`[segment-resolver] Segment "${segment[0].name}" resolved: ${results.length} contacts`);
    
    await db.update(segments)
      .set({ 
        estimatedCount: results.length,
        lastEvaluatedAt: new Date()
      })
      .where(eq(segments.id, segmentId));

    return results;
  }

  async evaluateContactForSegment(contactId: number, segmentId: number): Promise<boolean> {
    const segment = await db.select().from(segments).where(eq(segments.id, segmentId)).limit(1);
    
    if (!segment.length) return false;

    const contact = await db.select().from(contacts).where(eq(contacts.id, contactId)).limit(1);
    
    if (!contact.length) return false;

    const definition = segment[0].definitionJson as SegmentDefinition;
    
    if (!definition || !definition.rules || definition.rules.length === 0) {
      return false;
    }

    return this.evaluateContact(contact[0], definition);
  }

  evaluateContact(contact: ContactRow, definition: SegmentDefinition): boolean {
    const results = definition.rules.map(rule => this.evaluateRule(contact, rule));
    
    if (definition.logic === "OR") {
      return results.some(r => r === true);
    } else {
      return results.every(r => r === true);
    }
  }

  private evaluateRule(contact: ContactRow, rule: SegmentRule): boolean {
    const { field, operator, value } = rule;
    const contactValue = (contact as any)[field];

    switch (operator) {
      case "equals":
        return contactValue == value;
      case "not_equals":
        return contactValue != value;
      case "greater_than":
        return parseFloat(contactValue) > (value as number);
      case "less_than":
        return parseFloat(contactValue) < (value as number);
      case "greater_than_or_equals":
        return parseFloat(contactValue) >= (value as number);
      case "less_than_or_equals":
        return parseFloat(contactValue) <= (value as number);
      case "contains":
        return String(contactValue).includes(String(value));
      case "not_contains":
        return !String(contactValue).includes(String(value));
      case "starts_with":
        return String(contactValue).startsWith(String(value));
      case "ends_with":
        return String(contactValue).endsWith(String(value));
      case "is_null":
        return contactValue === null || contactValue === undefined;
      case "is_not_null":
        return contactValue !== null && contactValue !== undefined;
      case "in_list":
        return Array.isArray(value) && value.includes(contactValue);
      case "not_in_list":
        return Array.isArray(value) && !value.includes(contactValue);
      case "days_ago_greater":
        if (!contactValue) return false;
        const dateGt = new Date(contactValue);
        const thresholdGt = new Date();
        thresholdGt.setDate(thresholdGt.getDate() - (value as number));
        return dateGt < thresholdGt;
      case "days_ago_less":
        if (!contactValue) return false;
        const dateLt = new Date(contactValue);
        const thresholdLt = new Date();
        thresholdLt.setDate(thresholdLt.getDate() - (value as number));
        return dateLt > thresholdLt;
      default:
        return false;
    }
  }

  async getPreviewCount(definition: SegmentDefinition, brandId?: number): Promise<number> {
    const conditions: SQL[] = definition.rules
      .map(rule => this.buildCondition(rule))
      .filter((c): c is SQL => c !== null);

    if (conditions.length === 0) return 0;

    let whereClause: SQL;
    if (definition.logic === "OR") {
      whereClause = or(...conditions)!;
    } else {
      whereClause = and(...conditions)!;
    }

    if (brandId) {
      whereClause = and(whereClause, eq(contacts.brandId, brandId))!;
    }

    const result = await db.select({ count: sql<number>`count(*)::int` })
      .from(contacts)
      .where(whereClause);

    return result[0]?.count || 0;
  }
}

export const ENTERPRISE_SEGMENTS: { name: string; description: string; definition: SegmentDefinition }[] = [
  {
    name: "No Deposit (Leads)",
    description: "Players who registered but never deposited - perfect for first deposit bonus offers",
    definition: {
      rules: [
        { field: "totalDeposited", operator: "equals", value: 0 },
        { field: "status", operator: "equals", value: "active" }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "Bonus-Heavy Leads",
    description: "No deposits but received $50+ in bonuses - target with deposit incentives",
    definition: {
      rules: [
        { field: "totalDeposited", operator: "equals", value: 0 },
        { field: "totalBonuses", operator: "greater_than", value: 50 }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "Stalling VIPs",
    description: "VIP players ($288+) inactive for 7+ days - send personal re-engagement",
    definition: {
      rules: [
        { field: "financialSegment", operator: "equals", value: "VIP" },
        { field: "lastLoginAt", operator: "days_ago_greater", value: 7 }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "New Prospects (24h)",
    description: "Fresh registrations within 24 hours - send immediate welcome sequence",
    definition: {
      rules: [
        { field: "createdAt", operator: "days_ago_less", value: 1 },
        { field: "totalDeposited", operator: "equals", value: 0 }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "Active Depositors",
    description: "Players with deposits who are actively engaged",
    definition: {
      rules: [
        { field: "totalDeposited", operator: "greater_than", value: 0 },
        { field: "financialSegment", operator: "not_equals", value: "BonusHunter" },
        { field: "status", operator: "equals", value: "active" }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "VIP Tier",
    description: "High-value players with $288+ total deposits",
    definition: {
      rules: [
        { field: "financialSegment", operator: "equals", value: "VIP" }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "Promo Eligible",
    description: "Contacts eligible for promotional campaigns (excludes BonusHunters)",
    definition: {
      rules: [
        { field: "promoEligible", operator: "equals", value: true },
        { field: "status", operator: "equals", value: "active" }
      ],
      logic: "AND",
      isDynamic: true
    }
  },
  {
    name: "Churned (30 days)",
    description: "Players inactive for 30+ days - win-back campaign targets",
    definition: {
      rules: [
        { field: "lastLoginAt", operator: "days_ago_greater", value: 30 }
      ],
      logic: "AND",
      isDynamic: true
    }
  }
];

export const dynamicSegmentResolver = new DynamicSegmentResolver();
