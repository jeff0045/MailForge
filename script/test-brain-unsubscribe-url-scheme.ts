/**
 * Regression guard: Brain /deliver unsubscribeUrl scheme restriction (2026-07-05).
 *
 * Bug: brainDeliverySchema.unsubscribeUrl used a bare z.string().url(), which
 * accepts any scheme the WHATWG URL parser accepts — including javascript: and
 * data:. That value is baked into the List-Unsubscribe header.
 *
 * Fix: restrict unsubscribeUrl to http(s) only.
 *
 * This is a BEHAVIORAL test — it parses through the real schema. (Importing the
 * pipeline creates a lazy pg pool but never connects, so no DB is required; we
 * force-exit at the end to release the pool's event-loop handle.)
 *
 * Run: npx tsx script/test-brain-unsubscribe-url-scheme.ts
 */
process.env.UNSUBSCRIBE_SECRET = process.env.UNSUBSCRIBE_SECRET || "test-secret-for-regression";

const { brainDeliverySchema } = await import("../server/api/deliver-pipeline");

let failures = 0;
const fail = (m: string) => { console.error(`  FAIL: ${m}`); failures++; };
const ok = (m: string) => console.log(`  OK:   ${m}`);

console.log("\n[test-brain-unsubscribe-url-scheme]");

const base = {
  recipientEmail: "recipient@example.com",
  contactId: 1,
  renderedSubject: "s",
  renderedHtml: "<p>h</p>",
  fromEmail: "from@example.com",
  campaignId: 1,
};
const parse = (url: string) => brainDeliverySchema.safeParse({ ...base, unsubscribeUrl: url });

for (const bad of [
  "javascript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "ftp://x/y",
  "file:///etc/passwd",
  "  javascript:alert(1)",
]) {
  if (parse(bad).success) fail(`accepted dangerous unsubscribeUrl scheme: ${JSON.stringify(bad)}`);
  else ok(`rejected ${JSON.stringify(bad)}`);
}

for (const good of ["https://x.example.com/u?id=1", "http://x.example.com/u"]) {
  const r = parse(good);
  if (!r.success) fail(`rejected valid http(s) unsubscribeUrl: ${good}`);
  else ok(`accepted ${good}`);
}

if (failures > 0) {
  console.error(`\n[test-brain-unsubscribe-url-scheme] FAILED: ${failures} assertion(s)\n`);
  process.exit(1);
}
console.log("\n[test-brain-unsubscribe-url-scheme] PASS\n");
process.exit(0);
