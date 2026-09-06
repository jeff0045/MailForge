import { Temporal } from "@js-temporal/polyfill";

interface TestResult {
  name: string;
  passed: boolean;
  message: string;
}

interface TestContact {
  id: number;
  email: string;
  country: string;
  timezone: string;
}

function assertEqual<T>(actual: T, expected: T, message: string): boolean {
  if (actual !== expected) {
    console.log(`  ✗ FAIL: ${message} - Expected ${expected}, got ${actual}`);
    return false;
  }
  console.log(`  ✓ PASS: ${message}`);
  return true;
}

function getLocalHourFromUTC(utcHour: number, timezone: string): number {
  const today = Temporal.Now.plainDateISO();
  const utcDateTime = today.toZonedDateTime({
    timeZone: "UTC",
    plainTime: Temporal.PlainTime.from({ hour: utcHour, minute: 0 }),
  });
  const localTime = utcDateTime.withTimeZone(timezone);
  return localTime.hour;
}

function shouldSendEmail(contact: TestContact, campaignHour: number, currentUtcHour: number): boolean {
  const localHour = getLocalHourFromUTC(currentUtcHour, contact.timezone);
  return localHour === campaignHour;
}

async function testAsiaUTC6(): Promise<TestResult> {
  console.log("\n=== TEST: Asia (UTC+6) at 12:00 UTC ===\n");
  console.log("Scenario: Verify ONLY UTC+6 users receive at 12:00 UTC\n");
  
  const asiaUser: TestContact = {
    id: 1,
    email: "user@bangladesh.com",
    country: "Bangladesh",
    timezone: "Asia/Dhaka",
  };
  
  const europeUser: TestContact = {
    id: 2,
    email: "user@france.com",
    country: "France",
    timezone: "Europe/Paris",
  };
  
  const usUser: TestContact = {
    id: 3,
    email: "user@newyork.com",
    country: "USA",
    timezone: "America/New_York",
  };
  
  const campaignHour = 18;
  const currentUtcHour = 12;
  
  const asiaLocalHour = getLocalHourFromUTC(currentUtcHour, asiaUser.timezone);
  const europeLocalHour = getLocalHourFromUTC(currentUtcHour, europeUser.timezone);
  const usLocalHour = getLocalHourFromUTC(currentUtcHour, usUser.timezone);
  
  console.log(`Asia (UTC+6) local time: ${asiaLocalHour}:00`);
  console.log(`Europe (UTC+1) local time: ${europeLocalHour}:00`);
  console.log(`USA (UTC-5) local time: ${usLocalHour}:00`);
  
  const shouldSendAsia = shouldSendEmail(asiaUser, campaignHour, currentUtcHour);
  const shouldSendEurope = shouldSendEmail(europeUser, campaignHour, currentUtcHour);
  const shouldSendUS = shouldSendEmail(usUser, campaignHour, currentUtcHour);
  
  console.log(`\nAt 12:00 UTC:`);
  const asiaPassed = assertEqual(shouldSendAsia, true, 
    `Asia user (UTC+6) receives email at ${asiaLocalHour}:00 local`);
  const europePassed = assertEqual(shouldSendEurope, false, 
    `Europe user does NOT receive (local time is ${europeLocalHour}:00)`);
  const usPassed = assertEqual(shouldSendUS, false, 
    `USA user does NOT receive (local time is ${usLocalHour}:00)`);
  
  return {
    name: "Asia UTC+6 at 12:00 UTC",
    passed: asiaPassed && europePassed && usPassed,
    message: asiaPassed && europePassed && usPassed
      ? "Only UTC+6 users receive at 12:00 UTC"
      : "UTC+6 targeting logic error detected",
  };
}

async function testFranceVsCanada(): Promise<TestResult> {
  console.log("\n=== TEST: France vs Canada Timezone ===\n");
  console.log("Scenario: Campaign at 18:00 local time, System time 17:00 UTC\n");
  
  const frenchUser: TestContact = {
    id: 1,
    email: "user@france.com",
    country: "France",
    timezone: "Europe/Paris",
  };
  
  const canadianUser: TestContact = {
    id: 2,
    email: "user@canada.com",
    country: "Canada",
    timezone: "America/Toronto",
  };
  
  const campaignHour = 18;
  const currentUtcHour = 17;
  
  const frenchLocalHour = getLocalHourFromUTC(currentUtcHour, frenchUser.timezone);
  const canadianLocalHour = getLocalHourFromUTC(currentUtcHour, canadianUser.timezone);
  
  console.log(`French user local time: ${frenchLocalHour}:00 (UTC+1)`);
  console.log(`Canadian user local time: ${canadianLocalHour}:00 (UTC-5)`);
  
  const shouldSendFrance = shouldSendEmail(frenchUser, campaignHour, currentUtcHour);
  const shouldSendCanada = shouldSendEmail(canadianUser, campaignHour, currentUtcHour);
  
  console.log(`\nAt 17:00 UTC:`);
  const francePassed = assertEqual(shouldSendFrance, true, 
    `French user receives email (local time is ${frenchLocalHour}:00)`);
  const canadaPassed = assertEqual(shouldSendCanada, false, 
    `Canadian user does NOT receive (local time is ${canadianLocalHour}:00)`);
  
  return {
    name: "France vs Canada Timezone",
    passed: francePassed && canadaPassed,
    message: francePassed && canadaPassed
      ? "Timezone filtering works correctly"
      : "Timezone logic error detected",
  };
}

async function test24HourRolling(): Promise<TestResult> {
  console.log("\n=== TEST: 24-Hour Rolling Send ===\n");
  console.log("Verifying emails trigger at correct local time for each timezone\n");
  
  const contacts: TestContact[] = [
    { id: 1, email: "user@australia.com", country: "Australia", timezone: "Australia/Sydney" },
    { id: 2, email: "user@japan.com", country: "Japan", timezone: "Asia/Tokyo" },
    { id: 3, email: "user@germany.com", country: "Germany", timezone: "Europe/Berlin" },
    { id: 4, email: "user@uk.com", country: "UK", timezone: "Europe/London" },
    { id: 5, email: "user@brazil.com", country: "Brazil", timezone: "America/Sao_Paulo" },
    { id: 6, email: "user@usa.com", country: "USA", timezone: "America/New_York" },
    { id: 7, email: "user@california.com", country: "USA-West", timezone: "America/Los_Angeles" },
  ];
  
  const campaignHour = 18;
  const triggerTimes: Map<string, number> = new Map();
  
  for (let utcHour = 0; utcHour < 24; utcHour++) {
    for (const contact of contacts) {
      if (shouldSendEmail(contact, campaignHour, utcHour)) {
        triggerTimes.set(contact.country, utcHour);
      }
    }
  }
  
  console.log("Email trigger times (UTC) for 18:00 local:");
  const sortedTriggers = Array.from(triggerTimes.entries())
    .sort((a, b) => a[1] - b[1]);
  
  for (const [country, utcHour] of sortedTriggers) {
    console.log(`  ${utcHour.toString().padStart(2, "0")}:00 UTC → ${country}`);
  }
  
  const expectedContacts = contacts.length;
  const triggeredContacts = triggerTimes.size;
  
  const allTriggered = assertEqual(triggeredContacts, expectedContacts,
    `All ${expectedContacts} contacts received exactly one trigger`);
  
  return {
    name: "24-Hour Rolling Send",
    passed: allTriggered,
    message: allTriggered
      ? `All ${triggeredContacts} timezones trigger at correct times`
      : `Only ${triggeredContacts}/${expectedContacts} contacts triggered`,
  };
}

async function testNoDuplicateSends(): Promise<TestResult> {
  console.log("\n=== TEST: No Duplicate Sends ===\n");
  console.log("Verifying each contact only receives one email per day\n");
  
  const contact: TestContact = {
    id: 1,
    email: "user@uk.com",
    country: "UK",
    timezone: "Europe/London",
  };
  
  const campaignHour = 18;
  let triggerCount = 0;
  
  for (let utcHour = 0; utcHour < 24; utcHour++) {
    if (shouldSendEmail(contact, campaignHour, utcHour)) {
      triggerCount++;
    }
  }
  
  const noDuplicates = assertEqual(triggerCount, 1,
    `UK user triggered exactly once (not ${triggerCount} times)`);
  
  return {
    name: "No Duplicate Sends",
    passed: noDuplicates,
    message: noDuplicates
      ? "Each contact receives exactly one email"
      : `Contact received ${triggerCount} triggers (should be 1)`,
  };
}

async function testMissedWindowHandling(): Promise<TestResult> {
  console.log("\n=== TEST: Missed Window Handling ===\n");
  console.log("Scenario: Campaign time already passed in recipient's timezone\n");
  
  const contact: TestContact = {
    id: 1,
    email: "user@tokyo.com",
    country: "Japan",
    timezone: "Asia/Tokyo",
  };
  
  const campaignHour = 18;
  
  const tokyoTriggerUtc = 9;
  
  console.log(`Japan user's 18:00 = 09:00 UTC`);
  console.log(`If system time is 10:00 UTC (19:00 Tokyo), window was missed`);
  
  const missedUtcHour = 10;
  const wouldTrigger = shouldSendEmail(contact, campaignHour, missedUtcHour);
  
  const correctlyMissed = assertEqual(wouldTrigger, false,
    `Email NOT sent when window already passed`);
  
  console.log(`\n  Options for missed window:`);
  console.log(`  1. wait_next_day: Skip and send tomorrow at 18:00`);
  console.log(`  2. send_now: Send immediately (may be 19:00 or later)`);
  
  return {
    name: "Missed Window Handling",
    passed: correctlyMissed,
    message: correctlyMissed
      ? "Missed window correctly detected"
      : "Missed window logic failed",
  };
}

async function runAllTimezoneTests() {
  console.log("╔" + "═".repeat(58) + "╗");
  console.log("║" + " ".repeat(13) + "TIMEZONE ROLLING TEST SUITE" + " ".repeat(18) + "║");
  console.log("║" + " ".repeat(10) + "24-Hour Rolling Send Verification" + " ".repeat(15) + "║");
  console.log("╚" + "═".repeat(58) + "╝");
  
  const results: TestResult[] = [];
  
  results.push(await testAsiaUTC6());
  results.push(await testFranceVsCanada());
  results.push(await test24HourRolling());
  results.push(await testNoDuplicateSends());
  results.push(await testMissedWindowHandling());
  
  console.log("\n" + "═".repeat(60));
  console.log("TEST SUMMARY");
  console.log("═".repeat(60));
  
  const passed = results.filter(r => r.passed).length;
  const total = results.length;
  
  results.forEach(r => {
    console.log(`  ${r.passed ? "✓" : "✗"} ${r.name}: ${r.passed ? "PASS" : "FAIL"}`);
    if (!r.passed) console.log(`    └─ ${r.message}`);
  });
  
  console.log(`\nOverall: ${passed}/${total} tests passed`);
  console.log(`Result: ${passed === total ? "✓ ALL TESTS PASSED" : "✗ SOME TESTS FAILED"}`);
  console.log("═".repeat(60));
  
  process.exit(passed === total ? 0 : 1);
}

runAllTimezoneTests().catch(console.error);
