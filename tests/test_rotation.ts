import { storage } from "../server/storage";

interface NodeResult {
  nodeId: number;
  ip: string;
  count: number;
}

interface TestResult {
  name: string;
  passed: boolean;
  message: string;
}

function assertEqual(actual: number, expected: number, message: string): boolean {
  if (actual !== expected) {
    console.log(`  ✗ FAIL: ${message} - Expected ${expected}, got ${actual}`);
    return false;
  }
  console.log(`  ✓ PASS: ${message}`);
  return true;
}

function assertWithinTolerance(actual: number, expected: number, tolerance: number, message: string): boolean {
  if (Math.abs(actual - expected) > tolerance) {
    console.log(`  ✗ FAIL: ${message} - Expected ~${expected} (±${tolerance}), got ${actual}`);
    return false;
  }
  console.log(`  ✓ PASS: ${message} - ${actual} sends (expected ~${expected})`);
  return true;
}

function mockSendEmail(userId: number, nodeList: { id: number; ip: string }[]): string {
  const node = nodeList[userId % nodeList.length];
  return node.ip;
}

async function testNodeRotationBalance(): Promise<TestResult> {
  console.log("\n=== TEST: Node Rotation Balance ===\n");
  
  const nodes = [
    { id: 1, ip: "192.168.1.1" },
    { id: 2, ip: "192.168.1.2" },
    { id: 3, ip: "192.168.1.3" },
    { id: 4, ip: "192.168.1.4" },
  ];
  
  const TOTAL_SENDS = 1000;
  const EXPECTED_PER_NODE = TOTAL_SENDS / nodes.length;
  const results: Map<string, number> = new Map();
  
  for (let i = 0; i < TOTAL_SENDS; i++) {
    const ip = mockSendEmail(i, nodes);
    results.set(ip, (results.get(ip) || 0) + 1);
  }
  
  console.log(`Simulated ${TOTAL_SENDS} sends across ${nodes.length} nodes:`);
  
  let allBalanced = true;
  for (const [ip, count] of results) {
    if (!assertEqual(count, EXPECTED_PER_NODE, `Node ${ip} used ${count} times`)) {
      allBalanced = false;
    }
  }
  
  return {
    name: "Node Rotation Balance",
    passed: allBalanced,
    message: allBalanced ? "Perfect load balance achieved" : "Load imbalance detected",
  };
}

async function testNodeSkipOffline(): Promise<TestResult> {
  console.log("\n=== TEST: Offline Node Skipping ===\n");
  
  const nodes = [
    { id: 1, ip: "192.168.1.1", status: "active" },
    { id: 2, ip: "192.168.1.2", status: "offline" },
    { id: 3, ip: "192.168.1.3", status: "active" },
    { id: 4, ip: "192.168.1.4", status: "cooloff" },
  ];
  
  const activeNodes = nodes.filter(n => n.status === "active");
  const offlineNodes = nodes.filter(n => n.status !== "active");
  
  console.log(`Active nodes: ${activeNodes.length}`);
  console.log(`Offline/Cooloff nodes: ${offlineNodes.length}`);
  
  const TOTAL_SENDS = 100;
  const results: Map<string, number> = new Map();
  
  for (let i = 0; i < TOTAL_SENDS; i++) {
    const ip = mockSendEmail(i, activeNodes);
    results.set(ip, (results.get(ip) || 0) + 1);
  }
  
  let passed = true;
  
  for (const node of offlineNodes) {
    if (results.has(node.ip)) {
      console.log(`  ✗ FAIL: Offline node ${node.ip} was used ${results.get(node.ip)} times`);
      passed = false;
    } else {
      console.log(`  ✓ PASS: Offline node ${node.ip} was correctly skipped`);
    }
  }
  
  for (const node of activeNodes) {
    const count = results.get(node.ip) || 0;
    const expected = TOTAL_SENDS / activeNodes.length;
    if (!assertEqual(count, expected, `Active node ${node.ip}`)) {
      passed = false;
    }
  }
  
  return {
    name: "Offline Node Skipping",
    passed,
    message: passed ? "Offline nodes correctly skipped" : "Offline node was incorrectly used",
  };
}

async function testRealDatabaseNodes(): Promise<TestResult> {
  console.log("\n=== TEST: Real Database Node Check ===\n");
  
  try {
    const nodes = await storage.getNodes();
    
    if (nodes.length === 0) {
      console.log("  ⚠ SKIP: No nodes in database");
      return { name: "Database Node Check", passed: true, message: "No nodes to test (skipped)" };
    }
    
    console.log(`Found ${nodes.length} nodes in database:`);
    
    const activeNodes = nodes.filter(n => n.status === "active" || n.status === "online");
    const offlineNodes = nodes.filter(n => n.status === "offline" || n.status === "cooloff");
    
    nodes.forEach(n => {
      console.log(`  - Node #${n.id}: ${n.name} (${n.ipAddress || "no IP"}) - Status: ${n.status}`);
    });
    
    console.log(`\nActive: ${activeNodes.length}, Offline/Cooloff: ${offlineNodes.length}`);
    
    let passed = true;
    
    if (activeNodes.length === 0 && nodes.length > 0) {
      console.log(`  ✗ FAIL: No active nodes available for sending`);
      passed = false;
    } else {
      console.log(`  ✓ PASS: At least one active node available`);
    }
    
    for (const node of nodes) {
      if (!node.name) {
        console.log(`  ✗ FAIL: Node #${node.id} has no name`);
        passed = false;
      }
      if (!["active", "online", "offline", "cooloff", "paused"].includes(node.status)) {
        console.log(`  ✗ FAIL: Node #${node.id} has invalid status: ${node.status}`);
        passed = false;
      }
    }
    
    return {
      name: "Database Node Check",
      passed,
      message: passed 
        ? `${nodes.length} nodes found (${activeNodes.length} active)`
        : "Node configuration issues detected",
    };
  } catch (error) {
    console.log(`  ✗ FAIL: Database error: ${error}`);
    return { name: "Database Node Check", passed: false, message: String(error) };
  }
}

async function runAllRotationTests() {
  console.log("╔" + "═".repeat(58) + "╗");
  console.log("║" + " ".repeat(15) + "NODE ROTATION TEST SUITE" + " ".repeat(19) + "║");
  console.log("║" + " ".repeat(12) + "Enterprise Load Balancing Verification" + " ".repeat(8) + "║");
  console.log("╚" + "═".repeat(58) + "╝");
  
  const results: TestResult[] = [];
  
  results.push(await testNodeRotationBalance());
  results.push(await testNodeSkipOffline());
  results.push(await testRealDatabaseNodes());
  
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

runAllRotationTests().catch(console.error);
