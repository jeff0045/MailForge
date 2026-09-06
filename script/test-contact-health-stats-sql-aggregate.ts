/**
 * Regression guard: getContactHealthStats unbounded load (audit 2026-07-11).
 *
 * getContactHealthStats previously did `db.select({status}).from(contacts)`
 * with NO limit — every dashboard hit pulled all 295k+ contact status rows
 * into Node memory just to count four buckets. Under concurrent dashboard
 * traffic this is a memory/latency bomb on the hot path.
 *
 * The fix aggregates in SQL (GROUP BY status, count(*)) — constant memory
 * regardless of table size. This guard fails if anyone reverts to a full
 * table load inside that method.
 *
 * Pure source-grep test. Exit 0/1.
 */
import { readFileSync } from "fs";
import { resolve } from "path";

let failures = 0;
const fail = (msg: string) => { console.error(`  FAIL: ${msg}`); failures++; };
const ok = (msg: string) => console.log(`  OK:   ${msg}`);

console.log("\n[test-contact-health-stats-sql-aggregate]");

const src = readFileSync(resolve("server/storage.ts"), "utf8");

// Extract the method body (from signature to the next method at same indent).
const start = src.indexOf("async getContactHealthStats(");
if (start === -1) { fail("getContactHealthStats not found in server/storage.ts"); process.exit(1); }
const rest = src.slice(start);
const end = rest.search(/\n  async /);
const body = end === -1 ? rest.slice(0, 3000) : rest.slice(0, end);

// [A] Must aggregate in SQL.
if (/\.groupBy\(contacts\.status\)/.test(body)) ok("uses .groupBy(contacts.status)");
else fail("missing .groupBy(contacts.status) — aggregation must happen in SQL");

if (/count\(\*\)/.test(body)) ok("uses count(*) SQL aggregate");
else fail("missing count(*) aggregate in getContactHealthStats");

// [B] Must NOT load per-row statuses unbounded. The old bug selected only
// {status} from contacts with no groupBy/limit.
const selectsFromContacts = body.match(/\.from\(contacts\)/g) || [];
if (selectsFromContacts.length === 1) ok("exactly one query against contacts");
else fail(`expected exactly 1 .from(contacts) in method, found ${selectsFromContacts.length}`);

const hasUnboundedRowLoad = /\.from\(contacts\)\s*;/.test(body.replace(/\s+/g, " "));
if (!hasUnboundedRowLoad) ok("no unbounded row-load (query terminates in groupBy, not bare from(contacts))");
else fail("query ends at .from(contacts) with no groupBy — unbounded row load is back");

if (failures > 0) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log("\nAll checks passed.");
