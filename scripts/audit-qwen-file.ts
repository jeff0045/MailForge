#!/usr/bin/env tsx
/**
 * File-level (not diff-level) Qwen audit.
 * Sends the FULL contents of a file (or a chunk window of it) to Qwen3 Coder Plus
 * for an enterprise-grade review.
 *
 * Usage:
 *   tsx scripts/audit-qwen-file.ts <path> [--lines from-to]
 *   tsx scripts/audit-qwen-file.ts <path> --chunk N --of M    # chunked sweep
 *
 * Env: QWEN_API_KEY (required), QWEN_MODEL (default qwen3-coder-plus)
 */
import { readFileSync, statSync } from "node:fs";
import { generateText } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

const API_KEY = process.env.QWEN_API_KEY;
if (!API_KEY) {
  console.error("ERROR: QWEN_API_KEY not set");
  process.exit(1);
}

const BASE_URL =
  process.env.QWEN_BASE_URL ||
  "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
const MODEL = process.env.QWEN_MODEL || "qwen3-coder-plus";

const CHUNK_LINES = 2500;

const SYSTEM_PROMPT = `You are an adversarial principal engineer doing an enterprise-grade audit on a single source file.
This is the THIRD pass — an architect and a security agent already ran. Find what they missed.

HARD RULES — violating any of these voids your finding:
- Do NOT flag style/naming/formatting/comments
- Do NOT flag missing inline documentation
- Do NOT flag patterns that are explicitly idiomatic in Node.js (e.g. \`process.env.X || ""\`, \`Buffer.from(string)\` defaults to UTF-8, \`crypto.timingSafeEqual\` requires equal lengths so a length pre-check is REQUIRED)
- Do NOT speculate about behavior in code you cannot see
- Do NOT invent fixes that would make the code worse or crash
- Every finding MUST cite an exact line range and the verbatim offending code

Severity ladder:
- CRITICAL: real-world data loss, auth bypass, RCE, or panic-on-prod path
- HIGH: silent data corruption, race window observable in production, observable security gap
- MEDIUM: latent bug under specific load, missing input validation with a real attack path
- LOW: defensive-coding gap with no current exploit
- NIT: drop entirely (do not include)

Categories: correctness | race | security | data | ops | regression

Output STRICT JSON only — no markdown fences:
{
  "verdict": "PASS" | "CONCERNS" | "FAIL",
  "summary": "<one paragraph, factual, no fluff>",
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
    name: "dashscope",
    apiKey: API_KEY!,
    baseURL: BASE_URL,
  });
  const start = Date.now();
  const result = await generateText({
    model: provider(MODEL),
    system: SYSTEM_PROMPT,
    prompt: `File: ${path}\nChunk: ${label}\n\n${chunk}`,
    temperature: 0.1,
    maxRetries: 2,
  });
  const ms = Date.now() - start;
  let parsed: unknown;
  try {
    const cleaned = result.text.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "").trim();
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = { verdict: "PARSE_ERROR", raw: result.text.slice(0, 800) };
  }
  return { parsed, ms, tokens: result.usage?.totalTokens ?? 0 };
}

async function main() {
  const args = process.argv.slice(2);
  const path = args[0];
  if (!path) {
    console.error("Usage: tsx scripts/audit-qwen-file.ts <path> [--lines from-to]");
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
  console.error(`[qwen-audit-file] ${path} (${sizeKb}KB, ${text.split("\n").length} lines, ${chunks.length} chunk(s))`);

  const results: Array<{ chunk: number; result: any; ms: number; tokens: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const label = chunks.length > 1 ? `${i + 1}/${chunks.length}` : "full";
    const { parsed, ms, tokens } = await auditOnce(path, chunks[i], label);
    console.error(`  chunk ${i + 1}/${chunks.length}: ${ms}ms ${tokens}tok`);
    results.push({ chunk: i + 1, result: parsed, ms, tokens });
  }
  console.log(JSON.stringify({ file: path, chunks: results }, null, 2));
}

main().catch((e) => {
  console.error("[qwen-audit-file] FAILED:", e?.message || e);
  process.exit(1);
});
