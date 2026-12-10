import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue } from "../src/archive.js";
import { checkPages } from "../src/page-proof.js";
import { old, fixture } from "./fixture.js";

const page = {
  article: "Canal", revision: 1, passage: "Lead", from: 1, to: 4,
  page: 26, panel: "Side", medium: "Primary", checkedAt: 24,
};

test("a later physical proof uses exactly the material and edition selected during signoff", async t => {
  const w = await fixture();
  t.after(w.close);
  const output = w.get("edition.json");
  const envelope = await issue(w.inputs, 22, output);
  const collection = { schema: "gazette-pages/1", book: "CommunityBook", report: envelope.checksum,
    proofs: [page, page, { ...page, checkedAt: 25, medium: "Spare" }, { ...page, checkedAt: 21 }] };
  const input = w.get("proofs.json");
  await w.json("proofs.json", collection);
  const a = await checkPages(output, input, 23);
  assert.deepEqual(a.audit.map(row => row.code), ["before_signoff"]);
  assert.equal(a.missing.length, 1);
  const b = await checkPages(output, input, 25);
  assert.deepEqual(b.audit.map(row => row.code), ["before_signoff", "verified", "wrong_medium"]);
  assert.equal(b.pages[0].panels.length, 1);
  assert.deepEqual(b.missing, []);
  await w.json("proofs.json", { ...collection, report: "e".repeat(64) });
  await assert.rejects(checkPages(output, input, 25), /different edition report/);
});

test("material reuse may be legitimate, but a panel cannot claim two distinct excerpts", async t => {
  const w = await fixture();
  t.after(w.close);
  const another = '<cite passage="Lead" from="4" to="6" media="Primary" start="22" stop="24"/>';
  await writeFile(w.get("old.xml"), old.replace("</article>", another + "</article>"));
  const output = w.get("edition.json");
  const envelope = await issue(w.inputs, 22, output);
  const collection = { schema: "gazette-pages/1", book: "CommunityBook", report: envelope.checksum,
    proofs: [page, { ...page, from: 4, to: 6 }] };
  const input = w.get("proofs.json");
  await w.json("proofs.json", collection);
  const rejected = await checkPages(output, input, 25);
  assert.deepEqual(rejected.audit.map(row => row.code), ["panel_reused", "panel_reused"]);
  assert.equal(rejected.pages.length, 0);
  assert.equal(rejected.missing.length, 2);
  await w.json("proofs.json", { ...collection, proofs: [page, { ...page, from: 4, to: 6, panel: "Back" }] });
  const fixed = await checkPages(output, input, 25);
  assert.equal(fixed.pages[0].panels.length, 2);
  assert.equal(fixed.missing.length, 0);
  await w.json("proofs.json", { ...collection, proofs: [page, { ...page, panel: "Back" }] });
  assert.deepEqual((await checkPages(output, input, 25)).audit.map(row => row.code),
    ["competing_positions", "competing_positions"]);
});
