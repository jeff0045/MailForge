import { db } from "../db";
import { contacts } from "@shared/schema";
import { eq, and, sql } from "drizzle-orm";

export interface FTDTriggerResult {
  contactId: number;
  email: string;
  brandId: number | null;
  previousDeposits: number;
  newDeposits: number;
  welcomeEmailQueued: boolean;
}

export async function detectAndTriggerFTD(
  contactId: number,
  newDepositCount: number
): Promise<FTDTriggerResult | null> {
  const contact = await db
    .select()
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);

  if (!contact[0]) {
    console.log(`[ftd-tracker] Contact ${contactId} not found`);
    return null;
  }

  const c = contact[0];
  const previousDeposits = c.depositCount || 0;

  if (previousDeposits === 0 && newDepositCount > 0 && !c.ftdTriggered) {
    console.log(`[ftd-tracker] FTD detected for contact ${c.email} (ID: ${contactId})`);

    await db
      .update(contacts)
      .set({
        ftdTriggered: true,
        ftdTriggeredAt: new Date(),
        financialSegment: newDepositCount >= 1 ? "Depositor" : c.financialSegment,
      })
      .where(eq(contacts.id, contactId));

    return {
      contactId: c.id,
      email: c.email,
      brandId: c.brandId,
      previousDeposits,
      newDeposits: newDepositCount,
      welcomeEmailQueued: true,
    };
  }

  return null;
}

export async function scanForNewFTDs(): Promise<FTDTriggerResult[]> {
  const newDepositors = await db
    .select()
    .from(contacts)
    .where(
      and(
        sql`${contacts.depositCount} > 0`,
        eq(contacts.ftdTriggered, false),
        eq(contacts.marketingStatus, "Active")
      )
    )
    .limit(100);

  const results: FTDTriggerResult[] = [];

  for (const contact of newDepositors) {
    console.log(`[ftd-tracker] Marking FTD for ${contact.email}`);

    await db
      .update(contacts)
      .set({
        ftdTriggered: true,
        ftdTriggeredAt: new Date(),
      })
      .where(eq(contacts.id, contact.id));

    results.push({
      contactId: contact.id,
      email: contact.email,
      brandId: contact.brandId,
      previousDeposits: 0,
      newDeposits: contact.depositCount,
      welcomeEmailQueued: true,
    });
  }

  console.log(`[ftd-tracker] Processed ${results.length} new FTDs`);
  return results;
}

export async function getFTDStats(brandId?: number): Promise<{
  totalFTDs: number;
  ftdsToday: number;
  ftdsThisWeek: number;
  pendingFTDs: number;
}> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const weekAgo = new Date();
  weekAgo.setDate(weekAgo.getDate() - 7);
  weekAgo.setHours(0, 0, 0, 0);

  const baseCondition = brandId ? eq(contacts.brandId, brandId) : sql`1=1`;

  const [totalResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(contacts)
    .where(and(baseCondition, eq(contacts.ftdTriggered, true)));

  const [todayResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(contacts)
    .where(
      and(
        baseCondition,
        eq(contacts.ftdTriggered, true),
        sql`${contacts.ftdTriggeredAt} >= ${today}`
      )
    );

  const [weekResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(contacts)
    .where(
      and(
        baseCondition,
        eq(contacts.ftdTriggered, true),
        sql`${contacts.ftdTriggeredAt} >= ${weekAgo}`
      )
    );

  const [pendingResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(contacts)
    .where(
      and(
        baseCondition,
        sql`${contacts.depositCount} > 0`,
        eq(contacts.ftdTriggered, false)
      )
    );

  return {
    totalFTDs: Number(totalResult?.count || 0),
    ftdsToday: Number(todayResult?.count || 0),
    ftdsThisWeek: Number(weekResult?.count || 0),
    pendingFTDs: Number(pendingResult?.count || 0),
  };
}
