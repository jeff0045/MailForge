import { db } from "../server/db";
import { contacts } from "../shared/schema";
import { eq, and } from "drizzle-orm";
import * as fs from "fs";

const BRAND_ID = 3; // Europa777

interface VIPContact {
  userId: string;
  email: string;
  country: string;
  timezone: string;
  totalDeposits: number;
  totalBonus: number;
  totalCashback: number;
}

function parseCSV(content: string): VIPContact[] {
  const lines = content.trim().split("\n");
  const vips: VIPContact[] = [];

  for (let i = 1; i < lines.length; i++) {
    const values = lines[i].split(",");
    if (values.length < 10) continue;

    const email = values[2]?.trim().toLowerCase();
    if (!email || !email.includes("@")) continue;

    vips.push({
      userId: values[0]?.trim() || "",
      email: email,
      country: values[5]?.trim() || "",
      timezone: values[6]?.trim() || "",
      totalDeposits: parseFloat(values[7]) || 0,
      totalBonus: parseFloat(values[8]) || 0,
      totalCashback: parseFloat(values[9]) || 0,
    });
  }

  return vips;
}

function determineFinancialSegment(totalDeposits: number, totalBonus: number): string {
  const bonusRatio = totalDeposits > 0 ? totalBonus / totalDeposits : 0;

  if (totalDeposits >= 1000) {
    if (bonusRatio > 0.5) return "BonusHunter";
    return "VIP";
  } else if (totalDeposits >= 100) {
    if (bonusRatio > 0.5) return "BonusHunter";
    return "Depositor";
  } else if (totalDeposits > 0) {
    return "Depositor";
  }
  return "Lead";
}

async function importVIPs() {
  console.log("Starting Europa777 VIP import...");

  const csvPath = "./attached_assets/vip_users_export_(16)_1769266694379.csv";
  const content = fs.readFileSync(csvPath, "utf-8");
  const vips = parseCSV(content);

  console.log(`Parsed ${vips.length} VIP contacts`);

  let imported = 0;
  let updated = 0;
  let errors = 0;

  for (const vip of vips) {
    try {
      const financialSegment = determineFinancialSegment(vip.totalDeposits, vip.totalBonus);
      const promoEligible = financialSegment !== "BonusHunter";

      // Check if contact exists
      const [existing] = await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.email, vip.email), eq(contacts.brandId, BRAND_ID)))
        .limit(1);

      if (existing) {
        // Update existing contact
        await db
          .update(contacts)
          .set({
            externalUserId: vip.userId,
            country: vip.country || existing.country,
            timezone: vip.timezone || existing.timezone,
            totalDeposited: vip.totalDeposits.toString(),
            totalBonuses: vip.totalBonus.toString(),
            totalCashback: vip.totalCashback.toString(),
            financialSegment,
            promoEligible,
          })
          .where(eq(contacts.id, existing.id));
        updated++;
      } else {
        // Insert new contact
        await db.insert(contacts).values({
          email: vip.email,
          brandId: BRAND_ID,
          externalUserId: vip.userId,
          country: vip.country,
          timezone: vip.timezone,
          totalDeposited: vip.totalDeposits.toString(),
          totalBonuses: vip.totalBonus.toString(),
          totalCashback: vip.totalCashback.toString(),
          financialSegment,
          promoEligible,
          status: "active",
          sourceFile: "vip_users_export.csv",
        });
        imported++;
      }

      if ((imported + updated) % 100 === 0) {
        console.log(`Progress: ${imported} imported, ${updated} updated`);
      }
    } catch (err) {
      console.error(`Error importing ${vip.email}:`, err);
      errors++;
    }
  }

  console.log("\n=== Import Complete ===");
  console.log(`Imported: ${imported}`);
  console.log(`Updated: ${updated}`);
  console.log(`Errors: ${errors}`);

  process.exit(0);
}

importVIPs().catch(console.error);
