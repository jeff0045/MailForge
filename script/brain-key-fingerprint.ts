/**
 * Brain API key fingerprint — a SAFE way to compare the key Brain sends against the
 * key prod MailForge expects, WITHOUT either side ever printing the secret.
 *
 * The raw value is never logged. It prints only:
 *   - whether BRAIN_API_KEY is set
 *   - its byte length (catches trailing newline / whitespace, the #1 pm2 .env bug)
 *   - a non-reversible SHA-256 fingerprint (first 12 hex chars)
 *
 * Run it on the OVH prod host (where the real env lives):
 *   cd /home/ubuntu/mailforge && node -r dotenv/config ... OR via tsx if available.
 * Then run the SAME fingerprint over the key the Brain orchestrator is sending.
 * If both length AND fingerprint match, the keys are identical and the 401 is NOT a
 * key-value problem (look at headers / proxy stripping). If they differ, prod's
 * BRAIN_API_KEY != Brain's key — rotate them to match (see below).
 *
 * Optional: pass a candidate key as argv to fingerprint an arbitrary string, e.g.
 * to fingerprint Brain's key from the Brain host:
 *   npx tsx script/brain-key-fingerprint.ts "<the-key-brain-sends>"
 * (Prefer piping via env to avoid shell history: KEY=... npx tsx ... and read process.env.KEY.)
 */
import { createHash } from "crypto";

function fingerprint(label: string, value: string | undefined) {
  if (!value) {
    console.log(`${label}: NOT SET`);
    return;
  }
  const bytes = Buffer.from(value);
  const fp = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const trailingWs = /\s$/.test(value);
  console.log(
    `${label}: set | byteLength=${bytes.length} | sha256[0:12]=${fp}` +
      (trailingWs ? " | WARNING: trailing whitespace/newline detected" : ""),
  );
}

fingerprint("BRAIN_API_KEY (env on this host)", process.env.BRAIN_API_KEY);

const candidate = process.argv[2] ?? process.env.KEY;
if (candidate) {
  fingerprint("candidate key (argv/KEY)", candidate);
}
