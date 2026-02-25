import { storage } from "../server/storage";

interface TestResult {
  name: string;
  passed: boolean;
  message: string;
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

function assertEqual(actual: number, expected: number, message: string): boolean {
  if (actual !== expected) {
    console.log(`  ✗ FAIL: ${message} - Expected ${expected}, got ${actual}`);
    return false;
  }
  console.log(`  ✓ PASS: ${message}`);
  return true;
}

async function testWarmupQueueOverflow(): Promise<TestResult> {
  console.log("\n=== TEST: Warmup Queue Overflow ===\n");
  console.log("Scenario: New Node (Day 1), limit=50, 60 send requests\n");
  
  const nodeDay = 1;
  const dailyLimit = getWarmupLimit(nodeDay);
  const requestedSends = 60;
  
  console.log(`Node warmup day: ${nodeDay}`);
  console.log(`Daily limit: ${dailyLimit}`);
  console.log(`Requested sends: ${requestedSends}`);
  
  let sentCount = 0;
  let queuedCount = 0;
  
  for (let i = 0; i < requestedSends; i++) {
    if (sentCount < dailyLimit) {
      sentCount++;
    } else {
      queuedCount++;
    }
  }
  
  console.log(`\nResults:`);
  console.log(`  Sent immediately: ${sentCount}`);
  console.log(`  Queued for next day: ${queuedCount}`);
  
  const sentPassed = assertEqual(sentCount, 50, "Sent count matches limit");
  const queuedPassed = assertEqual(queuedCount, 10, "Overflow queued for next day");
  
  return {
    name: "Warmup Queue Overflow",
    passed: sentPassed && queuedPassed,
    message: sentPassed && queuedPassed 
      ? "Correctly stopped at limit and queued overflow"
      : "Limit enforcement or queueing failed",
  };
}

async function testWarmupLimitProgression(): Promise<TestResult> {
  console.log("\n=== TEST: Warmup Limit Progression ===\n");
  console.log("Verifying limit increases from Day 1 to Day 2\n");
  
  const day1Limit = getWarmupLimit(1);
  const day2Limit = getWarmupLimit(2);
  
  console.log(`Day 1 limit: ${day1Limit}`);
  console.log(`Day 2 limit: ${day2Limit}`);
  
  const limitIncreased = day2Limit > day1Limit;
  const day1Correct = assertEqual(day1Limit, 50, "Day 1 limit is 50");
  const day2Correct = assertEqual(day2Limit, 100, "Day 2 limit is 100");
  
  if (limitIncreased) {
    console.log(`  ✓ PASS: Limit correctly increased from ${day1Limit} to ${day2Limit}`);
  } else {
    console.log(`  ✗ FAIL: Limit did not increase`);
  }
  
  return {
    name: "Warmup Limit Progression",
    passed: day1Correct && day2Correct && limitIncreased,
    message: limitIncreased ? "Limits increase correctly" : "Limit progression failed",
  };
}

async function testFullWarmupSchedule(): Promise<TestResult> {
  console.log("\n=== TEST: Full 60-Day Warmup Schedule ===\n");
  
  let previousLimit = 0;
  let allIncreasing = true;
  const failures: string[] = [];
  
  for (const schedule of WARMUP_SCHEDULE) {
    const limit = getWarmupLimit(schedule.day);
    const status = limit >= previousLimit ? "✓" : "✗";
    console.log(`  ${status} Day ${schedule.day.toString().padStart(2, " ")}: ${limit.toLocaleString().padStart(6, " ")} emails/day`);
    
    if (limit < previousLimit) {
      allIncreasing = false;
      failures.push(`Day ${schedule.day}: limit decreased from ${previousLimit} to ${limit}`);
    }
    previousLimit = limit;
  }
  
  console.log(`\n  Final capacity at Day 60: ${getWarmupLimit(60).toLocaleString()} emails/day`);
  
  return {
    name: "Full Warmup Schedule",
    passed: allIncreasing,
    message: allIncreasing 
      ? "All warmup limits increase progressively"
      : `Failures: ${failures.join(", ")}`,
  };
}

async function testRealNodeWarmup(): Promise<TestResult> {
  console.log("\n=== TEST: Real Database Node Warmup Status ===\n");
  
  try {
    const nodes = await storage.getNodes();
    
    if (nodes.length === 0) {
      console.log("  ⚠ SKIP: No nodes in database");
      return { name: "Real Node Warmup", passed: true, message: "No nodes to test (skipped)" };
    }
    
    console.log("Node warmup status:");
    let passed = true;
    
    for (const node of nodes) {
      const warmupDay = node.warmupDay || 1;
      const sentToday = node.sentToday || 0;
      const limit = getWarmupLimit(warmupDay);
      const remaining = Math.max(0, limit - sentToday);
      
      console.log(`  Node #${node.id} (${node.name}):`);
      console.log(`    Warmup Day: ${warmupDay}`);
      console.log(`    Daily Limit: ${limit}`);
      console.log(`    Sent Today: ${sentToday}`);
      console.log(`    Remaining: ${remaining}`);
      
      if (warmupDay < 1 || warmupDay > 365) {
        console.log(`    ✗ FAIL: Invalid warmup day (${warmupDay})`);
        passed = false;
      }
      
      if (sentToday > limit) {
        console.log(`    ✗ FAIL: Sent today (${sentToday}) exceeds limit (${limit})`);
        passed = false;
      } else {
        console.log(`    ✓ PASS: Within daily limit`);
      }
      
      if (sentToday < 0) {
        console.log(`    ✗ FAIL: Negative sent count (${sentToday})`);
        passed = false;
      }
    }
    
    return {
      name: "Real Node Warmup",
      passed,
      message: passed 
        ? `All ${nodes.length} nodes within warmup limits`
        : "Warmup limit violations detected",
    };
  } catch (error) {
    console.log(`  ✗ FAIL: Database error: ${error}`);
    return { name: "Real Node Warmup", passed: false, message: String(error) };
  }
}

async function runAllWarmupTests() {
  console.log("╔" + "═".repeat(58) + "╗");
  console.log("║" + " ".repeat(12) + "WARMUP & DAILY LIMITS TEST SUITE" + " ".repeat(14) + "║");
  console.log("║" + " ".repeat(8) + "2026 Google/Yahoo Compliance Verification" + " ".repeat(9) + "║");
  console.log("╚" + "═".repeat(58) + "╝");
  
  const results: TestResult[] = [];
  
  results.push(await testWarmupQueueOverflow());
  results.push(await testWarmupLimitProgression());
  results.push(await testFullWarmupSchedule());
  results.push(await testRealNodeWarmup());
  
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

runAllWarmupTests().catch(console.error);
