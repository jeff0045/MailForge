#!/usr/bin/env tsx
/**
 * Fresh-eyes file-level OpenAI audit using gpt-5-mini (default) via the
 * already-installed @ai-sdk/openai-compatible provider pointed at OpenAI's
 * v1 API. Mirrors scripts/audit-qwen-file.ts but with a different model
 * family so a second auditor can catch what Qwen missed.
 *
 * Usage:
 *   tsx scripts/audit-openai.ts <path> [--lines from-to]
 *   tsx scripts/audit-openai.ts <path> --chunk N --of M
 *
 * Env: OPENAI_API_KEY (required), OPENAI_AUDIT_MODEL (default gpt-5-mini)
 */
import { readFileSync, statSync } from "node:fs";
import { generateText } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

const API_KEY = process.env.OPENAI_API_KEY;
if (!API_KEY) {
  console.error("ERROR: OPENAI_API_KEY not set");
  process.exit(1);
}

const BASE_URL = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
const MODEL = process.env.OPENAI_AUDIT_MODEL || "gpt-5-mini";
const CHUNK_LINES = 2500;

const SYSTEM_PROMPT = `You are an adversarial principal engineer auditing one source file from an enterprise email-delivery platform.
A previous audit (Qwen) ran with a ~91% false-positive rate. Your job is to find what BOTH the original engineers AND that audit missed, while emitting essentially zero false positives yourself.

HARD RULES — violating any voids your finding:
- Do NOT flag style / naming / formatting / comments / missing docs.
- Do NOT flag idiomatic Node patterns:
  - \`process.env.X || ""\` is fine.
  - \`Buffer.from(string)\` defaults to UTF-8 and is correct.
  - \`crypto.timingSafeEqual\` REQUIRES equal-length buffers, so a length pre-check is correct, not a bug.
  - Drizzle ORM's \`eq()\`, \`inArray()\`, and \`sql\` template are parameterized — they are NOT SQL injection.
  - Map/Set mutations on the JS event loop without an \`await\` between read and write are NOT races (single thread).
  - Hardcoded \`exec("...")\` strings with no user input are NOT command injection.
- Do NOT speculate about behavior in code you cannot see.
- Do NOT invent fixes that would crash, deadlock, or break invariants.
- Every finding MUST cite exact line range and quote the verbatim offending code.

Severity ladder:
- CRITICAL: real-world data loss, auth bypass, RCE, or guaranteed prod panic.
- HIGH: silent data corruption, observable race in prod, observable security gap.
- MEDIUM: latent bug under specific load, missing input validation with a real attack path.
- LOW: defensive-coding gap with no current exploit (use sparingly).
- NIT: drop entirely.

Categories: correctness | race | security | data | ops | regression

Output STRICT JSON only (no markdown fences):
{
  "verdict": "PASS" | "CONCERNS" | "FAIL",
  "summary": "<one paragraph, factual>",
  "findings": [
    { "severity": "...", "line": "<from-to>", "category": "...", "issue": "...", "evidence": "<verbatim code>", "fix": "<concrete patch>", "confidence": "high"|"medium"|"low" }
  ]
}

If the file is clean, return verdict PASS with empty findings. Honest negatives are valuable.`;

function chunkFile(text: string, chunkLines: number): string[] {
  const lines = text.split("\n");
  if (lines.length <= chunkLines) return [text];
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += chunkLines) {
    const slice = lines.slice(i, Math.min(i + chunkLines, lines.length));
    out.push(`// === LINES ${i + 1}–${i + slice.length} of ${lines.length} ===\n${slice.join("\n")}`);
  }
  return out;
}

async function auditOnce(path: string, chunk: string, label: string) {
  const provider = createOpenAICompatible({
    name: "openai",
    apiKey: API_KEY!,
    baseURL: BASE_URL,
  });
  const start = Date.now();
  // gpt-5 family does not accept a custom temperature — only the default (1).
  // gpt-4.x and gpt-3.x families honour temperature. Detect and skip the
  // override for gpt-5-* models so the call doesn't 400.
  const supportsTemp = !/^gpt-5/i.test(MODEL);
  const result = await generateText({
    model: provider(MODEL),
    system: SYSTEM_PROMPT,
    prompt: `File: ${path}\nChunk: ${label}\n\n${chunk}`,
    ...(supportsTemp ? { temperature: 0.1 } : {}),
    maxRetries: 2,
  });
  const ms = Date.now() - start;
  let parsed: unknown;
  try {
    const cleaned = result.text.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "").trim();
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = { verdict: "PARSE_ERROR", raw: result.text.slice(0, 1200) };
  }
  return { parsed, ms, tokens: result.usage?.totalTokens ?? 0 };
}

async function main() {
  const args = process.argv.slice(2);
  const path = args[0];
  if (!path) {
    console.error("Usage: tsx scripts/audit-openai.ts <path> [--lines from-to]");
    process.exit(1);
  }
  let text = readFileSync(path, "utf8");
  const linesIdx = args.indexOf("--lines");
  if (linesIdx !== -1) {
    const [from, to] = args[linesIdx + 1].split("-").map(Number);
    const all = text.split("\n");
    text = all.slice(from - 1, to).join("\n");
  }
  const sizeKb = (statSync(path).size / 1024).toFixed(1);
  const chunks = chunkFile(text, CHUNK_LINES);
  console.error(`[openai-audit] ${path} (${sizeKb}KB, ${text.split("\n").length} lines, ${chunks.length} chunk(s)) model=${MODEL}`);

  const results: Array<{ chunk: number; result: any; ms: number; tokens: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const label = chunks.length > 1 ? `${i + 1}/${chunks.length}` : "full";
    const { parsed, ms, tokens } = await auditOnce(path, chunks[i], label);
    console.error(`  chunk ${i + 1}/${chunks.length}: ${ms}ms ${tokens}tok`);
    results.push({ chunk: i + 1, result: parsed, ms, tokens });
  }
  console.log(JSON.stringify({ file: path, model: MODEL, chunks: results }, null, 2));
}

main().catch((e) => {
  console.error("[openai-audit] FAILED:", e?.message || e);
  process.exit(1);
});
