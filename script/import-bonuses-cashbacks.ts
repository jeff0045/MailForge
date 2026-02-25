import { db } from "../server/db";
import { contacts, bonuses, cashbacks } from "../shared/schema";
import { eq, sql } from "drizzle-orm";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VIP_THRESHOLD = 288;
const BONUS_HUNTER_RATIO = 0.5;

interface BonusCSVRow {
  id: string;
  user_id: string;
  promotion_id: string;
  deposit_id: string;
  deposit_amount: string;
  bonus_amount: string;
  wagering: string;
  wagered: string;
  claimed_amount: string;
  cancelled_balance: string;
  status: string;
  free_spins: string;
  used_spins: string;
  fs_claimed: string;
  game_id: string;
  fs_api_provider: string;
  expired_at: string;
  claimed_at: string;
  completed_at: string;
  cancelled_at: string;
  max_withdrawal: string;
  created_at: string;
  updated_at: string;
}

interface CashbackCSVRow {
  id: string;
  user_id: string;
  amount: string;
  claim_amount: string;
  deposit: string;
  status: string;
  wager_requirement: string;
  total_wager: string;
  reason: string;
  claim_before: string;
  expire_at: string;
  max_win: string;
  created_at: string;
  updated_at: string;
  user_cashback_balance_was: string;
  is_claimed: string;
  claimed_at: string;
}

function parseCSV(content: string): Record<string, string>[] {
  const lines = content.split("\n").filter(line => line.trim());
  if (lines.length < 2) return [];
  
  const headers = lines[0].split(",").map(h => h.replace(/"/g, "").trim());
  const rows: Record<string, string>[] = [];
  
  for (let i = 1; i < lines.length; i++) {
    const values: string[] = [];
    let current = "";
    let inQuotes = false;
    
    for (const char of lines[i]) {
      if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === "," && !inQuotes) {
        values.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
    values.push(current.trim());
    
    const row: Record<string, string> = {};
    headers.forEach((header, idx) => {
      row[header] = values[idx] || "";
    });
    rows.push(row);
  }
  
  return rows;
}

function calculateFinancialSegment(
  totalDeposited: number,
  totalBonuses: number
): { segment: string; promoEligible: boolean } {
  if (totalDeposited === 0) {
    return { segment: "Lead", promoEligible: true };
  }
  
  const bonusRatio = totalBonuses / totalDeposited;
  
  if (bonusRatio > BONUS_HUNTER_RATIO) {
    return { segment: "BonusHunter", promoEligible: false };
  }
  
  if (totalDeposited >= VIP_THRESHOLD) {
    return { segment: "VIP", promoEligible: true };
  }
  
  return { segment: "Depositor", promoEligible: true };
}

async function importBonuses(bonusRows: BonusCSVRow[]) {
  console.log(`\n📦 Importing ${bonusRows.length} bonus records...`);
  
  const bonusByUser: Record<string, number> = {};
  let imported = 0;
  
  for (const row of bonusRows) {
    const userId = row.user_id;
    const amount = parseFloat(row.bonus_amount) || 0;
    const claimedAmount = parseFloat(row.claimed_amount) || 0;
    const depositAmount = parseFloat(row.deposit_amount) || 0;
    const wagering = parseFloat(row.wagering) || 0;
    const wagered = parseFloat(row.wagered) || 0;
    const freespins = parseInt(row.free_spins) || 0;
    const usedSpins = parseInt(row.used_spins) || 0;
    
    if (!userId) continue;
    
    const totalValue = amount + claimedAmount;
    if (!bonusByUser[userId]) {
      bonusByUser[userId] = 0;
    }
    bonusByUser[userId] += totalValue;
    
    try {
      const existingBonus = await db.select().from(bonuses).where(eq(bonuses.externalId, row.id)).limit(1);
      
      if (existingBonus.length === 0) {
        await db.insert(bonuses).values({
          externalId: row.id,
          externalUserId: userId,
          externalPromotionId: row.promotion_id || null,
          depositAmount: depositAmount.toFixed(2),
          bonusAmount: amount.toFixed(2),
          wagering: wagering.toFixed(2),
          wagered: wagered.toFixed(2),
          claimedAmount: claimedAmount.toFixed(2),
          cancelledBalance: (parseFloat(row.cancelled_balance) || 0).toFixed(2),
          status: row.status === "3" ? "completed" : row.status === "2" ? "expired" : "active",
          freespins,
          usedSpins,
          maxWithdrawal: (parseFloat(row.max_withdrawal) || 0).toFixed(2),
          expiredAt: row.expired_at && row.expired_at !== "NULL" ? new Date(row.expired_at) : null,
          claimedAt: row.claimed_at && row.claimed_at !== "NULL" ? new Date(row.claimed_at) : null,
          completedAt: row.completed_at && row.completed_at !== "NULL" ? new Date(row.completed_at) : null,
          cancelledAt: row.cancelled_at && row.cancelled_at !== "NULL" ? new Date(row.cancelled_at) : null,
        });
        imported++;
      }
    } catch (error) {
      console.error(`Error importing bonus ${row.id}:`, error);
    }
  }
  
  console.log(`✅ Imported ${imported} new bonus records`);
  return bonusByUser;
}

async function importCashbacks(cashbackRows: CashbackCSVRow[]) {
  console.log(`\n💰 Importing ${cashbackRows.length} cashback records...`);
  
  const cashbackByUser: Record<string, number> = {};
  let imported = 0;
  
  for (const row of cashbackRows) {
    const userId = row.user_id;
    const amount = parseFloat(row.amount) || 0;
    const claimAmount = parseFloat(row.claim_amount) || 0;
    
    if (!userId) continue;
    
    const totalValue = claimAmount || amount;
    if (!cashbackByUser[userId]) {
      cashbackByUser[userId] = 0;
    }
    cashbackByUser[userId] += totalValue;
    
    try {
      const existingCashback = await db.select().from(cashbacks).where(eq(cashbacks.externalId, row.id)).limit(1);
      
      if (existingCashback.length === 0) {
        await db.insert(cashbacks).values({
          externalId: row.id,
          externalUserId: userId,
          amount: amount.toFixed(2),
          claimAmount: claimAmount.toFixed(2),
          depositRef: (parseFloat(row.deposit) || 0).toFixed(2),
          status: row.status === "4" ? "claimed" : row.status === "2" ? "expired" : "pending",
          wagerRequirement: (parseFloat(row.wager_requirement) || 0).toFixed(2),
          totalWager: (parseFloat(row.total_wager) || 0).toFixed(2),
          reason: row.reason || null,
          maxWin: (parseFloat(row.max_win) || 0).toFixed(2),
          isClaimed: row.is_claimed === "1",
          claimedAt: row.claimed_at && row.claimed_at !== "NULL" ? new Date(row.claimed_at) : null,
          expireAt: row.expire_at && row.expire_at !== "NULL" ? new Date(row.expire_at) : null,
        });
        imported++;
      }
    } catch (error) {
      console.error(`Error importing cashback ${row.id}:`, error);
    }
  }
  
  console.log(`✅ Imported ${imported} new cashback records`);
  return cashbackByUser;
}

async function updateContactFinancials(
  bonusByUser: Record<string, number>,
  cashbackByUser: Record<string, number>
) {
  console.log(`\n🔄 Updating contact financial segments...`);
  
  const allUserIds = new Set([
    ...Object.keys(bonusByUser),
    ...Object.keys(cashbackByUser)
  ]);
  
  let updated = 0;
  let bonusHunters = 0;
  let vips = 0;
  
  for (const userId of allUserIds) {
    const [contact] = await db.select().from(contacts).where(eq(contacts.externalUserId, userId)).limit(1);
    
    if (!contact) continue;
    
    const totalDeposited = parseFloat(contact.totalDeposited?.toString() || "0");
    const newTotalBonuses = bonusByUser[userId] || 0;
    const newTotalCashback = cashbackByUser[userId] || 0;
    const ngr = totalDeposited - newTotalBonuses - newTotalCashback;
    
    const { segment, promoEligible } = calculateFinancialSegment(totalDeposited, newTotalBonuses);
    
    await db.update(contacts)
      .set({
        totalBonuses: newTotalBonuses.toFixed(2),
        totalCashback: newTotalCashback.toFixed(2),
        netGamingRevenue: ngr.toFixed(2),
        financialSegment: segment,
        promoEligible,
        marketingStatus: promoEligible ? "Active" : "Blocked",
      })
      .where(eq(contacts.id, contact.id));
    
    updated++;
    if (segment === "BonusHunter") bonusHunters++;
    if (segment === "VIP") vips++;
  }
  
  console.log(`✅ Updated ${updated} contacts`);
  console.log(`   🚫 BonusHunters blocked: ${bonusHunters}`);
  console.log(`   ⭐ VIPs: ${vips}`);
}

async function main() {
  console.log("🎰 Brasil777.com Bonus/Cashback Import");
  console.log("=====================================");
  
  const bonusesPath = path.join(__dirname, "../attached_assets/bonuses_(10)_1768413729567.csv");
  const cashbacksPath = path.join(__dirname, "../attached_assets/cashbacks_(11)_1768413725307.csv");
  
  let bonusRows: BonusCSVRow[] = [];
  let cashbackRows: CashbackCSVRow[] = [];
  
  if (fs.existsSync(bonusesPath)) {
    const content = fs.readFileSync(bonusesPath, "utf-8");
    bonusRows = parseCSV(content) as BonusCSVRow[];
    console.log(`📂 Found ${bonusRows.length} bonus records`);
  } else {
    console.log("⚠️ Bonuses file not found:", bonusesPath);
  }
  
  if (fs.existsSync(cashbacksPath)) {
    const content = fs.readFileSync(cashbacksPath, "utf-8");
    cashbackRows = parseCSV(content) as CashbackCSVRow[];
    console.log(`📂 Found ${cashbackRows.length} cashback records`);
  } else {
    console.log("⚠️ Cashbacks file not found:", cashbacksPath);
  }
  
  const bonusByUser = await importBonuses(bonusRows);
  const cashbackByUser = await importCashbacks(cashbackRows);
  
  await updateContactFinancials(bonusByUser, cashbackByUser);
  
  const stats = await db.select({
    total: sql<number>`count(*)`,
    leads: sql<number>`count(*) filter (where financial_segment = 'Lead')`,
    depositors: sql<number>`count(*) filter (where financial_segment = 'Depositor')`,
    vips: sql<number>`count(*) filter (where financial_segment = 'VIP')`,
    bonusHunters: sql<number>`count(*) filter (where financial_segment = 'BonusHunter')`,
    blocked: sql<number>`count(*) filter (where marketing_status = 'Blocked')`,
  }).from(contacts);
  
  console.log("\n📊 Final Segmentation Stats:");
  console.log(stats[0]);
  
  console.log("\n✅ Import complete!");
  process.exit(0);
}

main().catch(err => {
  console.error("Fatal error:", err);
  process.exit(1);
});
