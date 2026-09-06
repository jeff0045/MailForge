/**
 * Regression: storage.updateNode MUST write an audit_log row for every
 * audited-field mutation. Locks in T-AUDIT-NODE (2026-05-24) which closed
 * the silent-pause vulnerability that hid the 2026-05-20 Mailgun pause and
 * 2026-05-22 SES pause (no forensic trail, no operator accountability).
 *
 * Sections:
 *   [A] Status-flip writes an audit_log row with action='node_status_<new>'
 *   [B] Non-status audited-field change writes action='node_update'
 *   [C] No-op update writes NO audit_log row
 *   [D] Static grep: PATCH /api/nodes/:id route passes context to updateNode
 *   [E] Static grep: every status-flipping system caller passes an actor tag
 */
import { db } from "../server/db";
import { storage } from "../server/storage";
import { nodes, auditLog } from "../shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { readFileSync } from "fs";

const TEST_NAME = `__audit_test_${Date.now()}`;

async function cleanup(nodeId: number | null) {
  if (nodeId != null) {
    try { await db.delete(auditLog).where(and(eq(auditLog.objectType, "node"), eq(auditLog.objectId, nodeId))); } catch {}
    try { await db.delete(nodes).where(eq(nodes.id, nodeId)); } catch {}
  }
}

async function main() {
  let nodeId: number | null = null;
  let failures = 0;
  const fail = (msg: string) => { console.error(`  [FAIL] ${msg}`); failures++; };
  const pass = (msg: string) => console.log(`  [OK] ${msg}`);

  try {
    // Create disposable test node
    const created = await storage.createNode({
      name: TEST_NAME,
      type: "smtp",
      host: "127.0.0.1",
      port: 25,
      username: "test",
      password: "test",
      status: "active",
      maxPerHour: 100,
      maxPerDay: 1000,
      tier: 1,
    } as any);
    nodeId = created.id;

    // [A] status flip
    console.log("[A] status flip → audit row with action=node_status_paused");
    await storage.updateNode(nodeId, { status: "paused" }, { userId: null, ipAddress: "127.0.0.1", actor: "test-suite" });
    const rowsA = await db.select().from(auditLog)
      .where(and(eq(auditLog.objectType, "node"), eq(auditLog.objectId, nodeId)))
      .orderBy(desc(auditLog.createdAt));
    if (rowsA.length !== 1) fail(`expected exactly 1 audit row after status flip, got ${rowsA.length}`);
    else if (rowsA[0].action !== "node_status_paused") fail(`expected action='node_status_paused', got '${rowsA[0].action}'`);
    else if ((rowsA[0].beforeState as any)?.status !== "active") fail(`expected beforeState.status='active', got '${(rowsA[0].beforeState as any)?.status}'`);
    else if ((rowsA[0].afterState as any)?.status !== "paused") fail(`expected afterState.status='paused', got '${(rowsA[0].afterState as any)?.status}'`);
    else if (rowsA[0].ipAddress !== "127.0.0.1") fail(`expected ipAddress='127.0.0.1', got '${rowsA[0].ipAddress}'`);
    else pass("status flip audited with before/after/ip");

    // [B] non-status audited-field change
    console.log("[B] maxPerDay change → audit row with action=node_update");
    await storage.updateNode(nodeId, { maxPerDay: 5000 }, { actor: "test-suite" });
    const rowsB = await db.select().from(auditLog)
      .where(and(eq(auditLog.objectType, "node"), eq(auditLog.objectId, nodeId)))
      .orderBy(desc(auditLog.createdAt));
    if (rowsB.length !== 2) fail(`expected 2 total audit rows after non-status update, got ${rowsB.length}`);
    else if (rowsB[0].action !== "node_update") fail(`expected action='node_update', got '${rowsB[0].action}'`);
    else if ((rowsB[0].afterState as any)?.maxPerDay !== 5000) fail(`expected afterState.maxPerDay=5000`);
    else pass("non-status mutation audited as node_update");

    // [C] no-op update writes nothing
    console.log("[C] no-op update → no new audit row");
    await storage.updateNode(nodeId, { maxPerDay: 5000 }, { actor: "test-suite" });
    const rowsC = await db.select().from(auditLog)
      .where(and(eq(auditLog.objectType, "node"), eq(auditLog.objectId, nodeId)));
    if (rowsC.length !== 2) fail(`expected no new audit row for no-op, total still 2, got ${rowsC.length}`);
    else pass("no-op update produced no audit row");

    // [D] static grep: PATCH route passes context
    console.log("[D] PATCH /api/nodes/:id route passes context to updateNode");
    const routes = readFileSync("server/routes.ts", "utf8");
    const patchBlock = routes.match(/app\.patch\("\/api\/nodes\/:id"[\s\S]{0,800}/);
    if (!patchBlock) fail("PATCH /api/nodes/:id route not found");
    else if (!/storage\.updateNode\(id,\s*req\.body,\s*\{[\s\S]*ipAddress/.test(patchBlock[0]))
      fail("PATCH route does not pass {ipAddress,...} context to storage.updateNode — silent-pause bug regressed");
    else pass("PATCH route passes context to storage.updateNode");

    // [E] static grep: EVERY updateNode call that flips status MUST carry
    // an actor tag — operator route OR system:* automated path. Lock all
    // 5 known callers + future-proof against new untagged callsites by
    // scanning every server/services/*.ts file.
    console.log("[E] every status-flipping updateNode caller carries actor tag");
    const tagChecks = [
      { file: "server/services/ip-reputation.ts", need: ['actor: "system:ip-reputation"'] },
      { file: "server/services/delivery-test-scheduler.ts", need: ['actor: "system:delivery-test-scheduler"'] },
      { file: "server/services/smart-ip-pool-manager.ts", need: ['actor: "system:smart-ip-pool-manager"'] },
      { file: "server/services/circuit-breaker.ts", need: ['actor: "system:circuit-breaker"'] },
      { file: "server/services/infrastructure-lifecycle-manager.ts", need: ['actor: "system:infrastructure-lifecycle-manager"', 'actor: "operator:lifecycle-activate"', 'actor: "operator:lifecycle-drain"'] },
    ];
    for (const { file, need } of tagChecks) {
      const src = readFileSync(file, "utf8");
      for (const tag of need) {
        if (!src.includes(tag)) fail(`${file} missing actor tag: ${tag}`);
      }
    }
    // Future-proofing: scan every services file (and routes.ts) for
    // updateNode(...) calls that flip status to a literal. We balance
    // parens to grab the WHOLE call (Date.now() etc. break naive regex)
    // then assert an actor: tag is present in the same call.
    const extractUpdateNodeCalls = (src: string): string[] => {
      const calls: string[] = [];
      const re = /updateNode\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        let depth = 1;
        let i = m.index + m[0].length;
        while (i < src.length && depth > 0) {
          const c = src[i];
          if (c === "(") depth++;
          else if (c === ")") depth--;
          i++;
        }
        calls.push(src.slice(m.index, i));
      }
      return calls;
    };
    const statusFlipRe = /\bstatus:\s*"(active|paused|disabled|draining|warmup)"/;
    const actorRe = /actor:\s*"(system|operator):/;
    const { readdirSync } = await import("fs");
    const services = readdirSync("server/services").filter(f => f.endsWith(".ts"));
    const scanTargets = [
      ...services.map(s => `server/services/${s}`),
      "server/routes.ts",
    ];
    for (const file of scanTargets) {
      const src = readFileSync(file, "utf8");
      for (const call of extractUpdateNodeCalls(src)) {
        if (statusFlipRe.test(call) && !actorRe.test(call)) {
          fail(`${file} has untagged status-flipping updateNode call:\n    ${call.slice(0, 200).replace(/\s+/g, " ")}`);
        }
      }
    }
    if (failures === 0) pass("all status-flipping callers tagged (5 known + balanced-paren scan of services + routes)");

  } finally {
    await cleanup(nodeId);
  }

  if (failures > 0) {
    console.error(`\n❌ test-node-audit-trail: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\n✅ test-node-audit-trail: all sections passed");
  process.exit(0);
}

main().catch(e => { console.error("test-node-audit-trail crashed:", e); process.exit(1); });
