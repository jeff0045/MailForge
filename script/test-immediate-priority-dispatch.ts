/**
 * Regression: T-IMMEDIATE-KICK (2026-05-25)
 *
 * Locks in the three fixes that close the bonus-email latency gap:
 *   [A] Zod schema for /api/v1/deliver accepts priority="immediate"
 *       (previously rejected with 400).
 *   [B] claimQueueItems ORDER BY ranks 'immediate' BEFORE 'high' BEFORE
 *       'normal' BEFORE everything else. Pre-fix, 'immediate' fell into
 *       the ELSE branch and sorted LAST.
 *   [C] /api/v1/deliver triggers kickBrainQueueWorker for immediate/high
 *       rows so they don't wait up to 1500ms for the next poll tick.
 *
 * Pure static-source asserts — no DB needed. Runs in the deploy gate.
 */
import { readFileSync } from "fs";

let failures = 0;
const fail = (msg: string) => { console.error(`  [FAIL] ${msg}`); failures++; };
const pass = (msg: string) => console.log(`  [OK] ${msg}`);

console.log("[A] /api/v1/deliver Zod priority enum includes 'immediate'");
{
  // Refactor #1 (2026-07-03): brainDeliverySchema moved from routes.ts into
  // the shared pipeline module server/api/deliver-pipeline.ts.
  const src = readFileSync("server/api/deliver-pipeline.ts", "utf8");
  const re = /priority:\s*z\.enum\(\[([^\]]+)\]\)\.optional\(\)/g;
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const enumStr = m[1];
    if (!enumStr.includes('"immediate"') && !enumStr.includes("'immediate'")) {
      fail(`Zod priority enum at offset ${m.index} missing 'immediate': ${enumStr.trim()}`);
    } else {
      found = true;
    }
  }
  if (!found) fail("no priority z.enum(...) found in server/api/deliver-pipeline.ts");
  else if (failures === 0) pass("every priority z.enum() in deliver-pipeline.ts accepts 'immediate'");
}

console.log("[B] claimQueueItems ORDER BY ranks 'immediate' first");
{
  const src = readFileSync("server/storage.ts", "utf8");
  // Find the claimQueueItems function body
  const fnStart = src.indexOf("async claimQueueItems(");
  if (fnStart < 0) fail("claimQueueItems function not found in storage.ts");
  else {
    const fnSlice = src.slice(fnStart, fnStart + 3500);
    // Must contain 'immediate' THEN 0 (or any rank lower than high's rank).
    const immediateMatch = /WHEN\s+sq\.priority\s*=\s*'immediate'\s+THEN\s+(\d+)/i.exec(fnSlice);
    const highMatch = /WHEN\s+sq\.priority\s*=\s*'high'\s+THEN\s+(\d+)/i.exec(fnSlice);
    const normalMatch = /WHEN\s+sq\.priority\s*=\s*'normal'\s+THEN\s+(\d+)/i.exec(fnSlice);
    if (!immediateMatch) fail("claimQueueItems ORDER BY has no 'immediate' rank — falls into ELSE (worst)");
    else if (!highMatch || !normalMatch) fail("claimQueueItems ORDER BY missing high/normal cases");
    else {
      const iRank = parseInt(immediateMatch[1], 10);
      const hRank = parseInt(highMatch[1], 10);
      const nRank = parseInt(normalMatch[1], 10);
      if (!(iRank < hRank && hRank < nRank)) {
        fail(`claimQueueItems rank order wrong: immediate=${iRank} high=${hRank} normal=${nRank} — must be immediate<high<normal`);
      } else {
        pass(`claimQueueItems ranks immediate(${iRank}) < high(${hRank}) < normal(${nRank})`);
      }
    }
  }
}

console.log("[C] kickBrainQueueWorker exported + wired into /api/v1/deliver");
{
  const workerSrc = readFileSync("server/services/brain-queue-worker.ts", "utf8");
  if (!/export\s+async\s+function\s+kickBrainQueueWorker\s*\(/.test(workerSrc)) {
    fail("brain-queue-worker.ts does not export kickBrainQueueWorker");
  } else {
    pass("kickBrainQueueWorker exported from brain-queue-worker.ts");
  }
  // Kick must respect isProcessing/stopRequested to avoid races with the
  // polling tick and shutdown drain.
  const fnIdx = workerSrc.indexOf("export async function kickBrainQueueWorker");
  if (fnIdx >= 0) {
    const fnBody = workerSrc.slice(fnIdx, fnIdx + 800);
    if (!/isProcessing\s*\|\|\s*stopRequested/.test(fnBody)) {
      fail("kickBrainQueueWorker missing isProcessing/stopRequested guard — can double-run with poll tick or race shutdown");
    } else {
      pass("kickBrainQueueWorker guards against double-run and shutdown race");
    }
  }
  const routesSrc = readFileSync("server/routes.ts", "utf8");
  if (!/kickBrainQueueWorker\s*\(/.test(routesSrc)) {
    fail("/api/v1/deliver does not call kickBrainQueueWorker — bonus emails still wait up to 1500ms");
  } else {
    pass("/api/v1/deliver wires kickBrainQueueWorker");
  }
  // Kick must be gated to immediate/high (not bulk normal/low) to avoid
  // kick-storms under bulk-send load.
  if (!/priority\s*===\s*"immediate"\s*\|\|\s*priority\s*===\s*"high"/.test(routesSrc) &&
      !/priority\s*===\s*'immediate'\s*\|\|\s*priority\s*===\s*'high'/.test(routesSrc)) {
    fail("/api/v1/deliver kick is not gated to immediate/high — risks kick-storm under bulk load");
  } else {
    pass("kick gated to immediate/high priority only (no kick-storm under bulk)");
  }
}

console.log("[D] Kick is fire-and-forget AFTER res.status(202) — never blocks Brain");
{
  const src = readFileSync("server/routes.ts", "utf8");
  // The kick block must appear AFTER res.status(202).json(...) inside the
  // /api/v1/deliver handler. Find the handler, then assert ordering.
  const handlerIdx = src.indexOf('app.post("/api/v1/deliver"');
  if (handlerIdx < 0) fail("/api/v1/deliver handler not found");
  else {
    const handlerEnd = src.indexOf("\n  });", handlerIdx);
    const handlerBody = src.slice(handlerIdx, handlerEnd > 0 ? handlerEnd : handlerIdx + 12000);
    const resIdx = handlerBody.indexOf("res.status(202).json(");
    const kickIdx = handlerBody.indexOf("kickBrainQueueWorker(");
    if (resIdx < 0 || kickIdx < 0) {
      fail("could not locate res.status(202) and/or kickBrainQueueWorker call inside /api/v1/deliver");
    } else if (kickIdx < resIdx) {
      fail("kickBrainQueueWorker is called BEFORE res.status(202) — Brain HTTP latency now depends on worker tick");
    } else {
      pass("kick fires AFTER 202 response (fire-and-forget — Brain never waits)");
    }
    // Must use setImmediate (or process.nextTick) so it doesn't run on the
    // same micro-tick as res.send and trip Express middleware ordering.
    // Match setImmediate(...) where the arrow body contains kickBrainQueueWorker
    // — tolerates the inner () of `() =>`.
    if (!/setImmediate\s*\([\s\S]{0,200}?kickBrainQueueWorker/.test(handlerBody)) {
      fail("kick is not wrapped in setImmediate — risks tripping Express response-finalize ordering");
    } else {
      pass("kick wrapped in setImmediate (clean fire-and-forget)");
    }
  }
}

if (failures > 0) {
  console.error(`\n❌ test-immediate-priority-dispatch: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\n✅ test-immediate-priority-dispatch: all sections passed");
process.exit(0);
