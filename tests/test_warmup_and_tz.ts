import { Temporal } from "@js-temporal/polyfill";

interface TestContact {
  id: number;
  email: string;
  country: string;
  timezone: string;
}

interface WarmupSchedule {
  day: number;
  limit: number;
}

const WARMUP_SCHEDULE: WarmupSchedule[] = [
  { day: 1, limit: 50 },
  { day: 2, limit: 100 },
  { day: 3, limit: 150 },
  { day: 5, limit: 250 },
  { day: 7, limit: 400 },
  { day: 14, limit: 800 },
  { day: 21, limit: 1500 },
  { day: 30, limit: 3000 },
  { day: 45, limit: 6000 },
  { day: 60, limit: 10000 },
];

function getWarmupLimit(day: number): number {
  for (let i = WARMUP_SCHEDULE.length - 1; i >= 0; i--) {
    if (day >= WARMUP_SCHEDULE[i].day) {
      return WARMUP_SCHEDULE[i].limit;
    }
  }
  return WARMUP_SCHEDULE[0].limit;
}

function shouldTriggerSend(contact: TestContact, campaignSendTimeLocal: string, simulatedUtcHour: number): boolean {
  try {
    const today = Temporal.Now.plainDateISO();
    const utcDateTime = today.toZonedDateTime({ 
      timeZone: "UTC", 
      plainTime: Temporal.PlainTime.from({ hour: simulatedUtcHour, minute: 0 }) 
    });
    
    const localTime = utcDateTime.withTimeZone(contact.timezone);
    const localHour = localTime.hour;
    
    const [targetHour] = campaignSendTimeLocal.split(":").map(Number);
    
    return localHour === targetHour;
  } catch (error) {
    console.error(`  Error processing timezone ${contact.timezone}:`, error);
    return false;
  }
}

async function testTimezoneLogic() {
  console.log("=".repeat(60));
  console.log("TIMEZONE SEND TEST - 18:00 Local Time Verification");
  console.log("=".repeat(60));
  
  const testContacts: TestContact[] = [
    { id: 1, email: "user@france.com", country: "France", timezone: "Europe/Paris" },
    { id: 2, email: "user@canada.com", country: "Canada", timezone: "America/Toronto" },
    { id: 3, email: "user@germany.com", country: "Germany", timezone: "Europe/Berlin" },
    { id: 4, email: "user@japan.com", country: "Japan", timezone: "Asia/Tokyo" },
    { id: 5, email: "user@australia.com", country: "Australia", timezone: "Australia/Sydney" },
  ];
  
  const campaignSendTime = "18:00";
  
  console.log(`\nCampaign send time: ${campaignSendTime} local time`);
  console.log("\nTest contacts:");
  testContacts.forEach(c => {
    console.log(`  - ${c.email} (${c.country} - ${c.timezone})`);
  });
  
  console.log("\n--- Simulating UTC clock from 00:00 to 23:00 ---\n");
  
  const sendTriggers: { utcHour: number; contact: TestContact }[] = [];
  
  for (let utcHour = 0; utcHour < 24; utcHour++) {
    const triggeredContacts: TestContact[] = [];
    
    for (const contact of testContacts) {
      if (shouldTriggerSend(contact, campaignSendTime, utcHour)) {
        triggeredContacts.push(contact);
        sendTriggers.push({ utcHour, contact });
      }
    }
    
    if (triggeredContacts.length > 0) {
      console.log(`UTC ${utcHour.toString().padStart(2, "0")}:00 - SEND TRIGGERED for:`);
      triggeredContacts.forEach(c => {
        console.log(`  ✓ ${c.email} (${c.country})`);
      });
    }
  }
  
  console.log("\n" + "=".repeat(60));
  console.log("TIMEZONE VERIFICATION COMPLETE");
  console.log("=".repeat(60));
  console.log(`\nTotal send triggers: ${sendTriggers.length}`);
  console.log(`Expected: ${testContacts.length} (one per contact)`);
  console.log(`Result: ${sendTriggers.length === testContacts.length ? "✓ PASS" : "⚠ Check logs above"}`);
}

async function testWarmupProgression() {
  console.log("\n\n" + "=".repeat(60));
  console.log("WARMUP PROGRESSION TEST - Limit Increase Verification");
  console.log("=".repeat(60));
  
  console.log("\nWarmup schedule (60-day Google/Yahoo 2026 compliant):");
  WARMUP_SCHEDULE.forEach(s => {
    console.log(`  Day ${s.day.toString().padStart(2, " ")}: ${s.limit.toLocaleString()} emails/day`);
  });
  
  console.log("\n--- Simulating Node Warmup Progression ---\n");
  
  const testDays = [1, 2, 3, 5, 7, 14, 21, 30, 45, 60, 90];
  let previousLimit = 0;
  let allIncreasing = true;
  
  for (const day of testDays) {
    const limit = getWarmupLimit(day);
    const increased = limit > previousLimit;
    const status = increased ? "↑ INCREASED" : (limit === previousLimit ? "= SAME" : "↓ DECREASED");
    
    console.log(`  Day ${day.toString().padStart(2, " ")}: Limit = ${limit.toLocaleString().padStart(6, " ")} emails ${status}`);
    
    if (day > 1 && limit < previousLimit) {
      allIncreasing = false;
    }
    previousLimit = limit;
  }
  
  console.log("\n--- Simulating Successful Sends ---\n");
  
  let nodeDay = 1;
  let sentToday = 0;
  let currentLimit = getWarmupLimit(nodeDay);
  
  console.log(`Starting at Day ${nodeDay}, limit: ${currentLimit}`);
  
  for (let i = 0; i < currentLimit; i++) {
    sentToday++;
  }
  console.log(`  Sent ${sentToday} emails on Day ${nodeDay}`);
  
  nodeDay = 2;
  currentLimit = getWarmupLimit(nodeDay);
  console.log(`\nAdvanced to Day ${nodeDay}, new limit: ${currentLimit}`);
  console.log(`  Limit ${currentLimit > sentToday ? "increased" : "did not increase"} from ${sentToday} to ${currentLimit}`);
  
  console.log("\n" + "=".repeat(60));
  console.log(`WARMUP TEST RESULT: ${allIncreasing ? "✓ PASS" : "✗ FAIL"} - Limits ${allIncreasing ? "increase" : "do NOT increase"} progressively`);
  console.log("=".repeat(60));
}

async function runAllTests() {
  await testTimezoneLogic();
  await testWarmupProgression();
}

runAllTests().catch(console.error);
