#!/usr/bin/env tsx
/**
 * Third-pass code audit using Qwen 2.5 Coder 32B Instruct
 * via Alibaba DashScope's OpenAI-compatible endpoint.
 *
 * Usage:
 *   tsx scripts/audit-qwen.ts                       # audit HEAD~1..HEAD
 *   tsx scripts/audit-qwen.ts HEAD~5 HEAD           # audit a range
 *   tsx scripts/audit-qwen.ts --staged              # audit staged changes
 *   tsx scripts/audit-qwen.ts --files a.ts b.ts     # audit specific files (working-tree diff vs HEAD)
 *   git diff main feature | tsx scripts/audit-qwen.ts --stdin
 *
 * Env:
 *   QWEN_API_KEY (required) — DashScope API key
 *   QWEN_BASE_URL (optional) — defaults to international endpoint
 *   QWEN_MODEL    (optional) — defaults to qwen2.5-coder-32b-instruct
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

const MAX_DIFF_BYTES = 180_000;

function sh(cmd: string): string {
  return execSync(cmd, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
}

function getDiff(): { diff: string; label: string } {
  const args = process.argv.slice(2);
  if (args.includes("--stdin")) {
    const diff = readFileSync(0, "utf8");
    return { diff, label: "stdin" };
  }
  if (args.includes("--staged")) {
    return { diff: sh("git diff --cached"), label: "staged" };
  }
  const filesIdx = args.indexOf("--files");
  if (filesIdx !== -1) {
    const files = args.slice(filesIdx + 1);
    return {
      diff: sh(`git diff HEAD -- ${files.map((f) => JSON.stringify(f)).join(" ")}`),
      label: `files: ${files.join(", ")}`,
    };
  }
  const positional = args.filter((a) => !a.startsWith("--"));
  if (positional.length === 2) {
    return {
      diff: sh(`git diff ${positional[0]} ${positional[1]}`),
      label: `${positional[0]}..${positional[1]}`,
    };
  }
  return { diff: sh("git diff HEAD~1 HEAD"), label: "HEAD~1..HEAD" };
}

function truncateDiff(diff: string): { diff: string; truncated: boolean } {
  if (diff.length <= MAX_DIFF_BYTES) return { diff, truncated: false };
  return {
    diff: diff.slice(0, MAX_DIFF_BYTES) + "\n\n[... TRUNCATED — diff exceeded budget ...]",
    truncated: true,
  };
}

const SYSTEM_PROMPT = `You are an adversarial senior code reviewer performing the THIRD audit pass on a diff.
Two prior passes (an architect and a security agent) have already run. Your job is to find what they missed.

Focus areas in priority order:
1. CORRECTNESS: off-by-one, wrong column/field names, type mismatches, async/await bugs, error swallowing
2. RACE CONDITIONS: concurrent writes, missing locks, TOCTOU, idempotency holes
3. SECURITY: authz bypass, injection, timing attacks, secret exposure, missing input validation
4. DATA INTEGRITY: silent fallbacks, missing FKs, orphaned rows, stale denormalized state
5. OPERATIONAL: missing observability, retries that loop forever, fail-open vs fail-closed
6. REGRESSION RISK: changes to shared utilities, missing tests, breaking API contracts

Output STRICT JSON with this shape — no markdown fences, no commentary:
{
  "verdict": "PASS" | "CONCERNS" | "FAIL",
  "summary": "<one paragraph>",
  "findings": [
    {
      "severity": "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "NIT",
      "file": "<path:line>",
      "category": "correctness" | "race" | "security" | "data" | "ops" | "regression",
      "issue": "<what is wrong>",
      "evidence": "<exact code or quote>",
      "fix": "<concrete remediation>"
    }
  ],
  "missed_by_prior_passes": ["<things you spotted that an architect/security pass would plausibly miss>"]
}

Be terse. Cite file:line. If the diff is benign, return verdict PASS with empty findings. Do NOT invent issues.`;

async function main() {
  const { diff: rawDiff, label } = getDiff();
  if (!rawDiff.trim()) {
    console.log(JSON.stringify({ verdict: "PASS", summary: "Empty diff.", findings: [], missed_by_prior_passes: [] }, null, 2));
    return;
  }
  const { diff, truncated } = truncateDiff(rawDiff);

  const provider = createOpenAICompatible({
    name: "dashscope",
    apiKey: API_KEY,
    baseURL: BASE_URL,
  });

  const start = Date.now();
  const result = await generateText({
    model: provider(MODEL),
    system: SYSTEM_PROMPT,
    prompt: `Diff range: ${label}${truncated ? " (TRUNCATED)" : ""}\n\n${diff}`,
    temperature: 0.1,
    maxRetries: 2,
  });
  const ms = Date.now() - start;

  let parsed: unknown;
  try {
    const cleaned = result.text.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "").trim();
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = { verdict: "PARSE_ERROR", raw: result.text };
  }

  console.error(
    `[qwen-audit] model=${MODEL} range=${label} latency=${ms}ms tokens=${result.usage?.totalTokens ?? "?"} truncated=${truncated}`,
  );
  console.log(JSON.stringify(parsed, null, 2));
}

main().catch((err) => {
  console.error("[qwen-audit] FAILED:", err?.message || err);
  process.exit(1);
});
