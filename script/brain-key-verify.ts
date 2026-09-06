/**
 * Brain API key VERIFIER — one-shot "is this the good key?" check, to be run ON THE OVH
 * PROD HOST (where the real env + network path to Brain live). It never prints the secret.
 *
 * It does three things and prints a single GOOD / BAD / INCONCLUSIVE verdict:
 *   1. Fingerprints this host's BRAIN_API_KEY (set?, byteLength, sha256[0:12], trailing ws).
 *   2. If you also provide Brain's key via the KEY env var, fingerprints it and prints
 *      whether the two are IDENTICAL (the only thing that makes the integration work).
 *   3. LIVE-tests the key against Brain's status endpoint (the ground truth): a 200 means
 *      Brain accepts this key (GOOD); 401/403 means key mismatch (BAD); a network error
 *      means it couldn't be reached from here (INCONCLUSIVE — run it from the OVH host).
 *
 * Usage (on OVH):
 *   cd /home/ubuntu/mailforge && npx tsx script/brain-key-verify.ts
 * To also compare against the key the Brain orchestrator is configured with:
 *   KEY="<brain-side-key>" npx tsx script/brain-key-verify.ts
 *   (prefer the KEY env var over argv so the secret never lands in shell history)
 *
 * Env used:
 *   BRAIN_API_KEY  - the key this host presents to Brain (required)
 *   BRAIN_URL      - defaults to http://142.44.211.13:5001
 *   KEY            - optional: Brain's configured key, to fingerprint-compare
 *   BRAIN_STATUS_PATH - defaults to /api/mailforge-incoming/brain-status
 */
import { createHash } from "crypto";
import http from "http";
import https from "https";
import { URL } from "url";

function fp(value: string): { byteLength: number; sha12: string; trailingWs: boolean } {
  const bytes = Buffer.from(value);
  return {
    byteLength: bytes.length,
    sha12: createHash("sha256").update(bytes).digest("hex").slice(0, 12),
    trailingWs: /\s$/.test(value),
  };
}

function probe(
  urlStr: string,
  apiKey: string,
  timeoutMs = 8000,
): Promise<{ ok: true; status: number } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(urlStr);
    } catch (e: any) {
      resolve({ ok: false, error: `bad BRAIN_URL: ${e.message}` });
      return;
    }
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      { method: "GET", headers: { "x-api-key": apiKey }, timeout: timeoutMs },
      (res) => {
        res.resume(); // drain
        resolve({ ok: true, status: res.statusCode ?? 0 });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: `timeout after ${timeoutMs}ms (firewalled? run on OVH host)` });
    });
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
    req.end();
  });
}

async function main() {
  const key = process.env.BRAIN_API_KEY;
  console.log("=== Brain API key verifier ===");

  if (!key) {
    console.log("BRAIN_API_KEY: NOT SET on this host");
    console.log("\nVERDICT: BAD — no key present to verify.");
    process.exitCode = 2;
    return;
  }

  const local = fp(key);
  console.log(
    `local BRAIN_API_KEY: set | byteLength=${local.byteLength} | sha256[0:12]=${local.sha12}` +
      (local.trailingWs ? " | WARNING: trailing whitespace/newline" : ""),
  );

  // Optional fingerprint comparison against Brain's configured key.
  const brainCandidate = process.env.KEY ?? process.argv[2];
  let fingerprintVerdict: "match" | "mismatch" | "unknown" = "unknown";
  if (brainCandidate) {
    const cand = fp(brainCandidate);
    console.log(
      `brain-side candidate (KEY): set | byteLength=${cand.byteLength} | sha256[0:12]=${cand.sha12}` +
        (cand.trailingWs ? " | WARNING: trailing whitespace/newline" : ""),
    );
    fingerprintVerdict = cand.sha12 === local.sha12 && cand.byteLength === local.byteLength ? "match" : "mismatch";
    console.log(`fingerprint comparison: ${fingerprintVerdict.toUpperCase()}`);
  }

  // Ground-truth live probe against Brain.
  const base = process.env.BRAIN_URL ?? "http://142.44.211.13:5001";
  const path = process.env.BRAIN_STATUS_PATH ?? "/api/mailforge-incoming/brain-status";
  const target = base.replace(/\/$/, "") + path;
  console.log(`\nprobing Brain: GET ${target} (x-api-key: <hidden>)`);
  const result = await probe(target, key);

  let verdict: string;
  if (!result.ok) {
    console.log(`probe failed: ${result.error}`);
    verdict =
      fingerprintVerdict === "match"
        ? "INCONCLUSIVE (couldn't reach Brain) — but fingerprints MATCH, key value is correct."
        : fingerprintVerdict === "mismatch"
          ? "BAD — fingerprints MISMATCH (Brain expects a different key). Reachability aside, align the keys."
          : "INCONCLUSIVE — couldn't reach Brain from here. Run on the OVH host, or provide KEY= to fingerprint-compare.";
  } else if (result.status === 200) {
    verdict = "GOOD — Brain accepts this key (HTTP 200).";
  } else if (result.status === 401 || result.status === 403) {
    verdict = `BAD — Brain rejected this key (HTTP ${result.status}). Key mismatch: this is NOT the good key.`;
  } else {
    console.log(`probe returned HTTP ${result.status}`);
    verdict = `INCONCLUSIVE — unexpected HTTP ${result.status} (not an auth verdict; check the endpoint/path).`;
  }

  console.log(`\nVERDICT: ${verdict}`);
}

main().catch((e) => {
  console.error("verifier error:", e?.message ?? e);
  process.exitCode = 1;
});
