/**
 * Regression guard: structured logger masks the generic `email` field (audit 2026-08-08).
 *
 * Why: the PII redaction list covered recipient/recipientEmail/fromEmail/ip
 * fields, but any slog call passing `{ email }` leaked the full address into
 * plain logs. The generic `email` key now gets the same local-part mask.
 *
 * Locks in: functional redaction through the real logger (console capture),
 * plus the existing fields staying masked.
 */
import { createLogger } from "../server/utils/structured-logger";

let failures = 0;
const check = (name: string, ok: boolean, detail?: string) => {
  if (ok) console.log(`  OK:   ${name}`);
  else { console.error(`  FAIL: ${name}${detail ? " — " + detail : ""}`); failures++; }
};

console.log("[test-logger-generic-email-redaction]");

const captured: string[] = [];
const origLog = console.log;
console.log = (msg?: unknown) => { captured.push(String(msg)); };
try {
  const log = createLogger("guard-test");
  log.info("email_test", {
    email: "johnsmith@example.com",
    recipientEmail: "janedoe@example.com",
    fromEmail: "sender@example.com",
    unrelated: "keep-me",
  });
} finally {
  console.log = origLog;
}

const line = captured.find(l => l.includes("email_test")) || "";
check("log line emitted", line.length > 0);
check("generic email masked", line.includes("jo***@example.com") && !line.includes("johnsmith@example.com"), line);
check("recipientEmail still masked", line.includes("ja***@example.com") && !line.includes("janedoe@example.com"));
check("fromEmail still masked", line.includes("se***@example.com") && !line.includes("sender@example.com"));
check("non-PII fields untouched", line.includes("keep-me"));

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
