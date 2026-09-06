import { db } from "../server/db";
import { contacts, brands } from "../shared/schema";
import { eq, sql } from "drizzle-orm";
import * as fs from "fs";
import * as path from "path";

interface UserRow {
  id: string;
  role: string;
  first_name: string | null;
  last_name: string | null;
  email: string;
  country: string | null;
  timezone: string | null;
  status: string;
  currency: string | null;
  affiliate_id: string | null;
  cashback: string;
  bonus_balance: string;
}

interface DepositRow {
  user_id: string;
  amount: string;
  currency: string;
  status: string;
}

function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

function parseCSV<T>(filePath: string, headerMap: Record<string, keyof T>): T[] {
  const content = fs.readFileSync(filePath, "utf-8");
  const lines = content.split("\n").filter(line => line.trim());
  if (lines.length === 0) return [];
  
  const headers = parseCSVLine(lines[0]);
  const headerIndex: Record<string, number> = {};
  headers.forEach((h, i) => {
    headerIndex[h.replace(/"/g, "")] = i;
  });
  
  const results: T[] = [];
  for (let i = 1; i < lines.length; i++) {
    const values = parseCSVLine(lines[i]);
    const obj: any = {};
    for (const [csvCol, objKey] of Object.entries(headerMap)) {
      const idx = headerIndex[csvCol];
      let val = idx !== undefined ? values[idx] : null;
      if (val === "NULL" || val === "" || val === undefined) val = null;
      else val = val?.replace(/^"|"$/g, "");
      obj[objKey] = val;
    }
    results.push(obj);
  }
  return results;
}

async function main() {
  console.log("Starting Brasil777 import...\n");
  
  const brandId = 1;
  
  console.log("Loading users CSV...");
  const users = parseCSV<UserRow>(
    path.join(process.cwd(), "attached_assets/users_(12)_1768413019302.csv"),
    {
      id: "id",
      role: "role",
      first_name: "first_name",
      last_name: "last_name",
      email: "email",
      country: "country",
      timezone: "timezone",
      status: "status",
      currency: "currency",
      affiliate_id: "affiliate_id",
      cashback: "cashback",
      bonus_balance: "bonus_balance",
    }
  );
  console.log(`Loaded ${users.length} users\n`);
  
  const playerUsers = users.filter(u => 
    u.role === "player" && 
    u.email && 
    u.email.includes("@") &&
    !u.email.includes("test") &&
    !u.email.endsWith("@casino777.com") &&
    !u.email.endsWith("@brasil777.com")
  );
  console.log(`Filtered to ${playerUsers.length} player accounts\n`);
  
  console.log("Loading deposits CSV...");
  const deposits = parseCSV<DepositRow>(
    path.join(process.cwd(), "attached_assets/deposits_(10)_1768413125136.csv"),
    {
      user_id: "user_id",
      amount: "amount",
      currency: "currency",
      status: "status",
    }
  );
  console.log(`Loaded ${deposits.length} deposit records\n`);
  
  const completedDeposits = deposits.filter(d => d.status === "completed");
  console.log(`Found ${completedDeposits.length} completed deposits\n`);
  
  const depositsByUser: Record<string, { count: number; total: number }> = {};
  for (const dep of completedDeposits) {
    const userId = dep.user_id;
    const amount = parseFloat(dep.amount) || 0;
    if (!depositsByUser[userId]) {
      depositsByUser[userId] = { count: 0, total: 0 };
    }
    depositsByUser[userId].count++;
    depositsByUser[userId].total += amount;
  }
  console.log(`Aggregated deposits for ${Object.keys(depositsByUser).length} unique users\n`);
  
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let ftdDetected = 0;
  const batchSize = 100;
  
  console.log("Importing contacts...\n");
  
  for (let i = 0; i < playerUsers.length; i += batchSize) {
    const batch = playerUsers.slice(i, i + batchSize);
    
    for (const user of batch) {
      try {
        const email = user.email.toLowerCase().trim();
        const deposit = depositsByUser[user.id] || { count: 0, total: 0 };
        
        const totalBonuses = parseFloat(user.bonus_balance) || 0;
        const totalCashback = parseFloat(user.cashback) || 0;
        const totalDeposited = deposit.total;
        const ngr = totalDeposited - totalBonuses - totalCashback;
        
        let financialSegment = "Lead";
        let promoEligible = true;
        let marketingStatus = "Active";
        
        if (totalDeposited > 0) {
          const bonusRatio = totalBonuses / totalDeposited;
          if (bonusRatio > 0.5) {
            financialSegment = "BonusHunter";
            promoEligible = false;
            marketingStatus = "Blocked";
          } else if (totalDeposited >= 288) {
            financialSegment = "VIP";
          } else {
            financialSegment = "Depositor";
          }
        }
        
        const isFTD = deposit.count > 0;
        
        const existing = await db
          .select()
          .from(contacts)
          .where(eq(contacts.email, email))
          .limit(1);
        
        if (existing[0]) {
          const prevDepositCount = existing[0].depositCount || 0;
          const nowFTD = prevDepositCount === 0 && deposit.count > 0;
          
          await db.update(contacts).set({
            brandId,
            firstName: user.first_name || existing[0].firstName,
            lastName: user.last_name || existing[0].lastName,
            country: user.country || existing[0].country,
            timezone: user.timezone || existing[0].timezone,
            externalUserId: user.id,
            affiliateId: user.affiliate_id || existing[0].affiliateId,
            totalDeposited: totalDeposited.toFixed(2),
            depositCount: deposit.count,
            totalBonuses: totalBonuses.toFixed(2),
            totalCashback: totalCashback.toFixed(2),
            netGamingRevenue: ngr.toFixed(2),
            financialSegment,
            promoEligible,
            marketingStatus,
            ftdTriggered: nowFTD || existing[0].ftdTriggered,
            ftdTriggeredAt: nowFTD ? new Date() : existing[0].ftdTriggeredAt,
          }).where(eq(contacts.id, existing[0].id));
          
          updated++;
          if (nowFTD) ftdDetected++;
        } else {
          await db.insert(contacts).values({
            email,
            brandId,
            firstName: user.first_name,
            lastName: user.last_name,
            country: user.country,
            timezone: user.timezone || "UTC",
            externalUserId: user.id,
            affiliateId: user.affiliate_id,
            status: user.status === "active" ? "active" : "inactive",
            totalDeposited: totalDeposited.toFixed(2),
            depositCount: deposit.count,
            totalBonuses: totalBonuses.toFixed(2),
            totalCashback: totalCashback.toFixed(2),
            netGamingRevenue: ngr.toFixed(2),
            financialSegment,
            promoEligible,
            marketingStatus,
            ftdTriggered: isFTD,
            ftdTriggeredAt: isFTD ? new Date() : null,
            sourceFile: "users_(12)_1768413019302.csv",
            importBatchId: "brasil777-import-" + new Date().toISOString().slice(0, 10),
            importedAt: new Date(),
          });
          
          imported++;
          if (isFTD) ftdDetected++;
        }
      } catch (err: any) {
        if (err?.code === "23505") {
          skipped++;
        } else {
          console.error(`Error importing ${user.email}:`, err.message);
          skipped++;
        }
      }
    }
    
    if ((i + batchSize) % 1000 === 0 || i + batchSize >= playerUsers.length) {
      console.log(`Progress: ${Math.min(i + batchSize, playerUsers.length)}/${playerUsers.length} (${imported} new, ${updated} updated, ${skipped} skipped)`);
    }
  }
  
  console.log("\n=== Import Complete ===");
  console.log(`Total processed: ${playerUsers.length}`);
  console.log(`New contacts: ${imported}`);
  console.log(`Updated contacts: ${updated}`);
  console.log(`Skipped: ${skipped}`);
  console.log(`FTDs detected: ${ftdDetected}`);
  console.log(`Users with deposits: ${Object.keys(depositsByUser).length}`);
  
  const stats = await db.select({
    total: sql<number>`count(*)`,
    leads: sql<number>`count(*) filter (where financial_segment = 'Lead')`,
    depositors: sql<number>`count(*) filter (where financial_segment = 'Depositor')`,
    vips: sql<number>`count(*) filter (where financial_segment = 'VIP')`,
    bonusHunters: sql<number>`count(*) filter (where financial_segment = 'BonusHunter')`,
  }).from(contacts).where(eq(contacts.brandId, brandId));
  
  console.log("\n=== Segment Breakdown ===");
  console.log(stats[0]);
  
  process.exit(0);
}

main().catch(console.error);
