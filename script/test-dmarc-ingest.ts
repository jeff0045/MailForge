#!/usr/bin/env tsx
/**
 * Regression guard for DMARC ingest decompression.
 *
 * Verifies:
 *  1. .gz roundtrip — gzip a tiny XML, run decompressAttachment, get XML back
 *  2. .zip roundtrip — same but with a single-entry zip (Yahoo + others)
 *  3. .xml passthrough — raw XML returns the same string
 *  4. Empty / corrupt zip returns null (graceful, no throw)
 *  5. ZIP with no .xml entry returns null with a warn (graceful)
 *  6. parseXml accepts the round-tripped XML and returns a non-null shape
 *
 * Pure-unit: no DB, no network. Safe to add to the regression suite.
 */
import * as zlib from "zlib";
import AdmZip from "adm-zip";
import { DmarcReportsService } from "../server/services/dmarc-reports";

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>google.com</org_name>
    <email>noreply-dmarc-support@google.com</email>
    <report_id>1234567890</report_id>
    <date_range><begin>1715731200</begin><end>1715817600</end></date_range>
  </report_metadata>
  <policy_published>
    <domain>example.com</domain>
    <adkim>r</adkim>
    <aspf>r</aspf>
    <p>none</p>
    <pct>100</pct>
  </policy_published>
  <record>
    <row>
      <source_ip>192.0.2.1</source_ip>
      <count>1</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
    </row>
    <identifiers><header_from>example.com</header_from></identifiers>
    <auth_results>
      <dkim><domain>example.com</domain><result>pass</result></dkim>
      <spf><domain>example.com</domain><result>pass</result></spf>
    </auth_results>
  </record>
</feedback>`;

let pass = 0;
let fail = 0;

function ok(name: string, cond: boolean, detail?: string) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function callDecomp(svc: any, data: Buffer, filename: string): Promise<string | null> {
  // decompressAttachment is private; reach in for testing. The shape is
  // intentionally narrow so swap-out is trivial if we ever expose a
  // public test seam.
  return await (svc as any).decompressAttachment(data, filename);
}

async function main() {
  console.log("=== test-dmarc-ingest ===");
  const svc = new DmarcReportsService();

  // 1) .gz roundtrip
  const gz = zlib.gzipSync(Buffer.from(SAMPLE_XML, "utf-8"));
  const gzOut = await callDecomp(svc, gz, "report.xml.gz");
  ok(".gz decompresses to original XML", gzOut === SAMPLE_XML,
    gzOut ? `len ${gzOut.length} vs ${SAMPLE_XML.length}` : "got null");

  // 2) .zip roundtrip
  const zip = new AdmZip();
  zip.addFile("google!example.com!1715731200!1715817600.xml", Buffer.from(SAMPLE_XML, "utf-8"));
  const zipBuf = zip.toBuffer();
  const zipOut = await callDecomp(svc, zipBuf, "report.zip");
  ok(".zip decompresses to original XML", zipOut === SAMPLE_XML,
    zipOut ? `len ${zipOut.length} vs ${SAMPLE_XML.length}` : "got null");

  // 3) .xml passthrough
  const xmlOut = await callDecomp(svc, Buffer.from(SAMPLE_XML, "utf-8"), "report.xml");
  ok(".xml passthrough returns identical content", xmlOut === SAMPLE_XML);

  // 4) corrupt zip → null (no throw)
  const corruptOut = await callDecomp(svc, Buffer.from("not a zip"), "broken.zip");
  ok("corrupt .zip returns null without throwing", corruptOut === null);

  // 5) zip with no xml → null
  const noXml = new AdmZip();
  noXml.addFile("readme.txt", Buffer.from("nothing here"));
  const noXmlOut = await callDecomp(svc, noXml.toBuffer(), "report.zip");
  ok(".zip with no xml entry returns null", noXmlOut === null);

  // 5a) Architect-flagged HIGH (2026-05-15): zip-bomb defenses.
  //   (a) input buffer over MAX_ZIP_INPUT (5 MB) is rejected outright.
  const oversizedInput = Buffer.alloc(6 * 1024 * 1024, 0);
  const oversizedOut = await callDecomp(svc, oversizedInput, "huge.zip");
  ok("oversized zip input (6MB) rejected", oversizedOut === null);

  //   (b) too many entries (>32) is rejected even if total size is small.
  const manyEntriesZip = new AdmZip();
  for (let i = 0; i < 33; i++) {
    manyEntriesZip.addFile(`entry${i}.xml`, Buffer.from("<x/>"));
  }
  const manyOut = await callDecomp(svc, manyEntriesZip.toBuffer(), "many.zip");
  ok("zip with 33 entries rejected", manyOut === null);

  //   (c) sanity: a 32-entry zip is still accepted and we get the first xml.
  const okZip = new AdmZip();
  for (let i = 0; i < 32; i++) {
    okZip.addFile(`entry${i}.xml`, Buffer.from(SAMPLE_XML, "utf-8"));
  }
  const okOut = await callDecomp(svc, okZip.toBuffer(), "ok.zip");
  ok("zip with 32 entries accepted (returns first xml)", okOut === SAMPLE_XML);

  // 6) parseXml round-trip
  const parsed = svc.parseXml(SAMPLE_XML);
  ok("parseXml returns non-null on sample", parsed !== null);
  ok("parseXml extracts orgName=google.com", parsed?.orgName === "google.com",
    `got ${parsed?.orgName}`);
  ok("parseXml extracts policy.domain=example.com", parsed?.policy.domain === "example.com",
    `got ${parsed?.policy.domain}`);

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
