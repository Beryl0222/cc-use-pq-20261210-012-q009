import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogue, old, revised } from "./fixture.js";
import { readRules, coverage } from "../src/catalogue.js";
import { receipt, sha } from "../src/receipts.js";
import { reconstruct } from "../src/history.js";
import { review } from "../src/review.js";

const content = (id: string, text: string, size = 17) => receipt(id, Buffer.from(text), size);

test("source-local structural errors preserve other independently delivered articles", () => {
  const partial = content("Partial", old + '<article id="Other" revision="1" received="11" publisher="Council">');
  const valid = content("Valid", old, 1);
  assert.equal(partial.editions.length, 0);
  assert.equal(partial.problem, "article was not closed");
  assert.equal(valid.editions[0].checksum, sha(old));
  const output = reconstruct([partial, valid], catalogue.ownership, 45);
  assert.deepEqual(output.editions.map(x => x.source), ["Valid"]);
  assert.deepEqual(output.decisions.map(x => x.status), ["adopted"]);
});

test("late revision, duplicate, competing revision and altered predecessor use explicit outcomes", () => {
  const a = content("Alpha", old);
  const b = content("Beta", revised);
  const bCopy = content("BetaCopy", revised);
  assert.equal(reconstruct([b, a], catalogue.ownership, 39).editions[0].edition.revision, 1);
  const after = reconstruct([bCopy, b, a], catalogue.ownership, 40);
  assert.equal(after.editions[0].source, "Beta");
  assert.deepEqual(after.decisions.map(x => x.status), ["adopted", "adopted", "repeat"]);
  const changed = content("BetaClash", revised.replace("新志", "续修"));
  const dispute = reconstruct([changed, a, b], catalogue.ownership, 40);
  assert.equal(dispute.editions[0].edition.revision, 1);
  assert.deepEqual(dispute.decisions.map(x => x.status), ["adopted", "disputed", "disputed"]);
  const stale = content("Later", revised.replace(sha(old), "0".repeat(64)));
  assert.deepEqual(reconstruct([a, stale], catalogue.ownership, 40).decisions.map(r => r.status),
    ["adopted", "wrong_predecessor"]);
});

test("unauthorized revision does not compete with a valid publisher", () => {
  const inputs = [content("Unofficial", old.replace("Council", "Another")), content("Original", old)];
  const checked = reconstruct(inputs, catalogue.ownership, 50);
  assert.equal(checked.editions.length, 1);
  assert.equal(checked.editions[0].source, "Original");
  assert.deepEqual(checked.decisions.map(x => x.status).sort(), ["adopted", "unauthorized"]);
  assert.throws(() => reconstruct(inputs, [...catalogue.ownership, ...catalogue.ownership], 50), /duplicate/);
});

test("media review observes received and withdrawn times without changing the text edition", () => {
  const source = content("Valid", old);
  const rules = readRules(catalogue);
  const inventory = new Map(rules.media.map(row => [row.id, row]));
  const selections = [10, 20, 34, 35].map(at => review(source.editions[0], inventory, at).outcomes[0]);
  assert.deepEqual(selections.map(x => x.status), ["alternate", "approved", "approved", "alternate"]);
  assert.deepEqual(selections.map(x => x.review[0].status), ["not_received", "available", "available", "withdrawn"]);
  assert.ok(selections.every(x => x.quoted === "巷𠀀桥"));
  assert.deepEqual(rules.media[0].available, [{ start: 0, stop: 30 }]);
  assert.deepEqual(coverage([{ start: 16, stop: 18 }, { start: 22, stop: 26 }], { start: 15, stop: 25 }),
    [{ start: 15, stop: 16 }, { start: 18, stop: 22 }]);
});

test("two overlapping excerpts take neither candidate, while adjacent text may be separately issued", () => {
  const end = old.indexOf("</article>");
  const extra = '<cite passage="Lead" from="3" to="5" media="Primary" start="16" stop="18"/>';
  const article = content("Original", old.slice(0, end) + extra + old.slice(end)).editions[0];
  const rules = readRules(catalogue);
  const inventory = new Map(rules.media.map(row => [row.id, row]));
  assert.deepEqual(review(article, inventory, 20).outcomes.map(x => x.status), ["clash", "clash"]);
  const adjacent = content("Original", old.slice(0, end) + extra.replace('from="3"', 'from="4"') + old.slice(end)).editions[0];
  assert.deepEqual(review(adjacent, inventory, 20).outcomes.map(x => x.status), ["approved", "approved"]);
});

test("overlap sweep flags enclosing intervals while invalid positions remain separate work", () => {
  const start = old.indexOf("<cite");
  const wire = old.slice(0, start);
  const quote = (from: number, to: number) =>
    '<cite passage="Lead" from="' + from + '" to="' + to + '" media="Primary" start="16" stop="18"/>';
  const rules = readRules(catalogue);
  const inventory = new Map(rules.media.map(row => [row.id, row]));
  const material = content("Original", wire + quote(0, 5) + quote(1, 2) + quote(4, 5)
    + quote(5, 6) + quote(5, 8) + "</article>");
  const actual = review(material.editions[0], inventory, 20);
  assert.deepEqual(actual.outcomes.map(finding => finding.status),
    ["clash", "clash", "clash", "approved", "bad_excerpt"]);
  assert.equal(actual.outcomes[3].quoted, "井");
  assert.equal(actual.outcomes[4].quoted, undefined);
  assert.deepEqual(actual.outcomes[4].review, []);
});
