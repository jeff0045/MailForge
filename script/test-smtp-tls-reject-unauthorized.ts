/**
 * Regression (audit 2026-06-10): SMTP TLS validates remote relay certs.
 *
 * The SMTP provider previously hard-coded `rejectUnauthorized: false` on both
 * the implicit-TLS (port 465) connect and the STARTTLS upgrade, accepting ANY
 * certificate and exposing the relay leg to MITM. The fix derives
 * `rejectUnauthorized` from a single var: secure-by-default (true) for remote
 * relays, driven by SMTP_TLS_REJECT_UNAUTHORIZED, and only relaxed for
 * loopback relays. This guards against a regression back to the literal
 * `rejectUnauthorized: false`.
 *
 * Pure static test: no DB. Exits 0 on pass, 1 on any failure.
 */
import { readFileSync } from "fs";
import { join } from "path";

const repoRoot = process.cwd();
let failed = 0;

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    console.error(`  FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok   ${msg}`);
  }
}

const src = readFileSync(join(repoRoot, "server/providers/smtp.ts"), "utf8");

console.log("[A] no hard-coded rejectUnauthorized:false anywhere in smtp.ts");
const hardcoded = src.match(/rejectUnauthorized\s*:\s*false/g) || [];
assert(
  hardcoded.length === 0,
  `no literal \`rejectUnauthorized: false\` (found ${hardcoded.length})`,
);

console.log("[B] rejectUnauthorized is derived secure-by-default from env");
assert(
  /const\s+rejectUnauthorized\s*=/.test(src),
  "a single `rejectUnauthorized` var drives both TLS paths",
);
assert(
  /process\.env\.SMTP_TLS_REJECT_UNAUTHORIZED\s*!==\s*["']false["']/.test(src),
  "default is secure (true) unless SMTP_TLS_REJECT_UNAUTHORIZED=false",
);
assert(
  /isLocalhost\s*\n?\s*\?\s*false/.test(src) || /isLocalhost\s*\?\s*false/.test(src),
  "loopback relays are exempted from cert validation",
);

console.log("[C] both TLS connects use the derived var + SNI servername");
const usages = src.match(/rejectUnauthorized\s*[,}]/g) || [];
assert(
  usages.length >= 2,
  `both TLS connects reference the derived rejectUnauthorized (found ${usages.length})`,
);
const sni = src.match(/servername:\s*connectHost/g) || [];
assert(
  sni.length >= 2,
  `both TLS connects set servername for proper SNI validation (found ${sni.length})`,
);

if (failed === 0) {
  console.log("\nPASS: SMTP TLS validates remote relay certs by default.");
  process.exit(0);
} else {
  console.error(`\nFAIL: ${failed} assertion(s) failed.`);
  process.exit(1);
}
