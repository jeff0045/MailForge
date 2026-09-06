/**
 * Regression guard for server/utils/brain-payload-consistency.ts.
 *
 * Run: npx tsx script/test-brain-consistency.ts
 * Exit code 0 = all pass, 1 = any failure.
 *
 * No vitest/jest dependency — just plain assertions so it works in CI and
 * locally without adding to package.json.
 */

import {
  checkBrainPayloadConsistency,
  getConsistencyMode,
  type ConsistencyInput,
  type ConsistencyResult,
} from "../server/utils/brain-payload-consistency";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    const msg = detail ? `${name} — ${detail}` : name;
    failures.push(msg);
    console.error(`  ✗ ${msg}`);
  }
}

function describe(group: string, fn: () => void): void {
  console.log(`\n${group}`);
  fn();
}

function expect(input: ConsistencyInput): ConsistencyResult {
  return checkBrainPayloadConsistency(input);
}

describe("RULE 1 — metadata.freeSpins > 0 must be reflected in body", () => {
  // The exact regression case from email #2644825 (QW66 / 100 Free Spins / no body mention).
  const r = expect({
    renderedSubject: "⚡ Player, we miss you! Claim 100 Free Spins now",
    renderedHtml: "<html><body><p>Your 200% match bonus is ready and waiting at Europa777.</p><p>Bonus Code: QW66</p></body></html>",
    metadata: { promoCode: "QW66", freeSpins: "100", bonusCode: "QW66" },
  });
  assert("rejects QW66-style payload (subject+meta promise spins, body silent)", !r.ok, JSON.stringify(r));
  assert("rule is freespins_promised_not_delivered", r.rule === "freespins_promised_not_delivered");

  // metadata says 0 free spins → not the freespins rule's problem
  const r2 = expect({
    renderedSubject: "Your bonus",
    renderedHtml: "<p>200% match bonus.</p>",
    metadata: { promoCode: "QW66", freeSpins: "0" },
  });
  assert("freeSpins=0 is fine (no rule 1 trigger)", r2.ok || r2.rule !== "freespins_promised_not_delivered");

  // metadata says 50 free spins, body mentions Spanish "50 tiradas gratis" → OK
  const r3 = expect({
    renderedSubject: "Tu bono",
    renderedHtml: "<p>50 tiradas gratis y 100% bono de depósito.</p>",
    metadata: { promoCode: "ES50", freeSpins: "50" },
  });
  assert("Spanish 'tiradas gratis' counts as free-spin mention", r3.ok, JSON.stringify(r3));

  // German variant
  const r4 = expect({
    renderedSubject: "Dein Bonus",
    renderedHtml: "<p>100 Freispiele warten auf dich.</p>",
    metadata: { freeSpins: "100" },
  });
  assert("German 'Freispiele' counts as free-spin mention", r4.ok, JSON.stringify(r4));

  // No metadata at all + no body free-spin mention → rule 1 doesn't trigger
  const r5 = expect({
    renderedSubject: "Hello",
    renderedHtml: "<p>200% match bonus only.</p>",
    metadata: {},
  });
  assert("missing metadata.freeSpins doesn't trigger rule 1", r5.ok || r5.rule !== "freespins_promised_not_delivered");
});

describe("RULE 2 — subject promises free spins, body must too", () => {
  const r = expect({
    renderedSubject: "Claim 50 Free Spins now",
    renderedHtml: "<p>Your 200% match bonus is ready.</p>",
    metadata: { promoCode: "X" }, // no freeSpins meta → rule 1 won't fire
  });
  assert("rejects subject-promises-50-FS / body-silent", !r.ok, JSON.stringify(r));
  assert("rule is subject_freespins_not_in_body", r.rule === "subject_freespins_not_in_body");

  // Subject promises spins, body delivers spins → OK
  const r2 = expect({
    renderedSubject: "Claim 50 Free Spins",
    renderedHtml: "<p>50 free spins are waiting for you. Use code XYZ.</p>",
    metadata: {},
  });
  assert("subject + body both mention free spins → OK", r2.ok, JSON.stringify(r2));
});

describe("RULE 3 — body must not contain 3+ distinct match-bonus percentages", () => {
  // CB200-style chaos: body crams 200% + 300% + 400% bonus mentions
  const r = expect({
    renderedSubject: "Bonus",
    renderedHtml:
      "<p>Get a 200% match bonus, plus a 300% deposit bonus, and a 400% extra bonus today.</p>",
    metadata: {},
  });
  assert("rejects 3-percentage chaos", !r.ok, JSON.stringify(r));
  assert("rule is body_multiple_match_percentages", r.rule === "body_multiple_match_percentages");

  // Single coherent 400% mention → OK
  const r2 = expect({
    renderedSubject: "Bonus",
    renderedHtml: "<p>Claim your 400% match bonus today. Wagering 35x applies.</p>",
    metadata: {},
  });
  assert("single 400% bonus → OK", r2.ok, JSON.stringify(r2));

  // Two distinct percentages (e.g. match + cashback) — common, allowed
  const r3 = expect({
    renderedSubject: "Bonus",
    renderedHtml: "<p>Get a 100% match bonus and 50% cashback boost.</p>",
    metadata: {},
  });
  assert("two distinct bonus % → OK (legitimate combo offers)", r3.ok, JSON.stringify(r3));

  // Layout/marketing 100% strings should not be counted
  const r4 = expect({
    renderedSubject: "Bonus",
    renderedHtml:
      "<style>.col{width:100%;height:50%}</style><p>Get a 400% match bonus. We are 100% trusted and 100% safe.</p>",
    metadata: {},
  });
  assert("CSS 100% / '100% trusted' phrases don't count as bonus %", r4.ok, JSON.stringify(r4));
});

describe("Mode handling", () => {
  const orig = process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE;
  process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE = "off";
  assert("mode=off returns 'off'", getConsistencyMode() === "off");
  process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE = "enforce";
  assert("mode=enforce returns 'enforce'", getConsistencyMode() === "enforce");
  process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE = "log";
  assert("mode=log returns 'log'", getConsistencyMode() === "log");
  process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE = "GARBAGE";
  assert("garbage mode falls back to 'log'", getConsistencyMode() === "log");
  process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE = undefined;
  delete process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE;
  assert("undefined mode defaults to 'log'", getConsistencyMode() === "log");
  if (orig !== undefined) process.env.BRAIN_PAYLOAD_CONSISTENCY_MODE = orig;
});

describe("Edge cases — HTML entities, nested tags, i18n", () => {
  // Portuguese "rodadas grátis" with named-entity accent
  const r1 = expect({
    renderedSubject: "Bônus",
    renderedHtml: "<p>50 rodadas gr&aacute;tis te esperam.</p>",
    metadata: { freeSpins: "50" },
  });
  assert("PT 'gr&aacute;tis' (named entity) decodes → free-spin match", r1.ok, JSON.stringify(r1));

  // Same but numeric entity
  const r2 = expect({
    renderedSubject: "Bônus",
    renderedHtml: "<p>50 rodadas gr&#225;tis te esperam.</p>",
    metadata: { freeSpins: "50" },
  });
  assert("PT 'gr&#225;tis' (numeric entity) decodes → free-spin match", r2.ok, JSON.stringify(r2));

  // Hex numeric entity
  const r3 = expect({
    renderedSubject: "Bônus",
    renderedHtml: "<p>50 rodadas gr&#xE1;tis te esperam.</p>",
    metadata: { freeSpins: "50" },
  });
  assert("PT 'gr&#xE1;tis' (hex entity) decodes → free-spin match", r3.ok, JSON.stringify(r3));

  // Tag-split keyword: "free <b>spins</b>" — after tag strip becomes "freespins" (no space)
  // Our regex uses \s* so this should still match.
  const r4 = expect({
    renderedSubject: "Spins",
    renderedHtml: "<p>50 free <b>spins</b> are waiting.</p>",
    metadata: { freeSpins: "50" },
  });
  assert("nested-tag 'free <b>spins</b>' still matches", r4.ok, JSON.stringify(r4));

  // Multilingual subject (Spanish) promises spins, body delivers in Spanish
  const r5 = expect({
    renderedSubject: "Reclama 100 tiradas gratis ahora",
    renderedHtml: "<p>Tus 100 tiradas gratis ya están listas.</p>",
    metadata: {},
  });
  assert("Spanish subject promises + Spanish body delivers → OK", r5.ok, JSON.stringify(r5));

  // German subject promises Freispiele, body silent → caught
  const r6 = expect({
    renderedSubject: "Hol dir 100 Freispiele",
    renderedHtml: "<p>200% Einzahlungsbonus heute.</p>",
    metadata: {},
  });
  assert("German subject promises Freispiele but body silent → rejected", !r6.ok && r6.rule === "subject_freespins_not_in_body", JSON.stringify(r6));

  // Rule 3 with i18n bonus context (Portuguese "depósito" with accent entity)
  const r7 = expect({
    renderedSubject: "Bônus",
    renderedHtml:
      "<p>Bônus de 200% no dep&oacute;sito, mais 300% bônus extra, e 400% recarga hoje.</p>",
    metadata: {},
  });
  assert("Rule 3 catches PT 3-percentage chaos with entity-encoded 'depósito'", !r7.ok && r7.rule === "body_multiple_match_percentages", JSON.stringify(r7));

  // CSS values inside <style> with entities should still not trigger Rule 3
  const r8 = expect({
    renderedSubject: "Bônus",
    renderedHtml:
      "<style>.col{width:100%}.row{height:50%}.box{margin:75%}</style><p>Get a 400% match bonus today.</p>",
    metadata: {},
  });
  assert("CSS percentages don't sneak past entity decoder into Rule 3", r8.ok, JSON.stringify(r8));
});

describe("Defensive — empty / missing payloads", () => {
  assert("empty input is OK", expect({}).ok);
  assert("null metadata is OK", expect({ renderedSubject: "Hi", renderedHtml: "<p>Hello</p>", metadata: null as any }).ok);
  assert("only subject (no html) is OK even if subject promises spins", expect({ renderedSubject: "Claim 100 Free Spins" }).ok);
});

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.error("\nFailures:");
  for (const f of failures) console.error("  - " + f);
  process.exit(1);
}
process.exit(0);
