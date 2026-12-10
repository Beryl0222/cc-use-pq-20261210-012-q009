import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { issue } from "../src/archive.js";
import { exhibition } from "../src/exhibition.js";
import { compareExhibits, issueExhibit, verifyExhibit } from "../src/exhibit-record.js";
import { sha } from "../src/receipts.js";
import { catalogue, fixture, old } from "./fixture.js";

async function exhibitFixture() {
  const w = await fixture();
  const second = '<cite passage="Lead" from="4" to="6" media="Spare" start="17" stop="22"/>';
  await writeFile(w.get("old.xml"), old.replace("</article>", second + "</article>"));
  const issued = w.get("issued.json");
  const entry = await issue(w.inputs, 22, issued);
  const primary = Buffer.from("west-street");
  const spare = Buffer.from("east-street");
  await Promise.all([writeFile(w.get("a.bin"), primary), writeFile(w.get("b.bin"), spare)]);
  await w.json("assets.json", { assets: [
    { id: "Primary", file: "a.bin", length: primary.length, hash: sha(primary) },
    { id: "Spare", file: "b.bin", length: spare.length, hash: sha(spare) },
  ] });
  const proof = { schema: "gazette-pages/1", book: catalogue.book, report: entry.checksum, proofs: [
    { article: "Canal", revision: 1, passage: "Lead", from: 1, to: 4, page: 1,
      panel: "First", medium: "Primary", checkedAt: 23 },
    { article: "Canal", revision: 1, passage: "Lead", from: 4, to: 6, page: 2,
      panel: "Second", medium: "Spare", checkedAt: 25 },
  ] };
  const plan = { schema: "gazette-exhibit/1", programme: "Evening", budget: primary.length, routes: [
    { id: "AFirst", pages: [1, 2], required: true },
    { id: "Second", pages: [1], required: true, panels: [{ page: 1, panel: "First" }] },
    { id: "Optional", pages: [1], required: false },
  ] };
  await Promise.all([w.json("proofs.json", proof), w.json("plan.json", plan)]);
  const paths = { report: issued, proofs: w.get("proofs.json"), assets: w.get("assets.json"), plan: w.get("plan.json") };
  return { ...w, paths, proof, plan, primary };
}

test("route selection defers incomplete mandatory stops and shares already charged files", async t => {
  const w = await exhibitFixture();
  t.after(w.close);
  const { report, proofs, assets, plan } = w.paths;
  const run = (at: number) => exhibition(report, proofs, assets, plan, at);
  const early = await run(24);
  assert.deepEqual(early.stops.map(row => [row.id, row.reason, row.committedBytes]), [
    ["AFirst", "missing_proof_or_asset", 0], ["Second", "ready", w.primary.length], ["Optional", "ready", 0],
  ]);
  assert.equal(early.programState, "required_route_pending");
  assert.deepEqual(early.selection, ["Primary"]);
  const late = await run(25);
  assert.equal(late.stops[0].reason, "byte_budget");
  assert.equal(late.consumed, w.primary.length);
  assert.deepEqual(late.stops[0].unresolved, []);
  assert.equal(late.stops[1].approved, true);
  assert.equal(late.stops[2].committedBytes, 0);
  await w.json("plan.json", { ...w.plan, budget: w.primary.length * 2 });
  const enlarged = await run(25);
  assert.equal(enlarged.programState, "ready");
  assert.deepEqual(enlarged.selection, ["Primary", "Spare"]);
  assert.equal(enlarged.stops[0].committedBytes, w.primary.length * 2);
  assert.equal(enlarged.stops[1].committedBytes, 0);
});

test("a verified page cannot substitute a missing obligatory panel", async t => {
  const w = await exhibitFixture();
  t.after(w.close);
  const { report, proofs, assets, plan } = w.paths;
  await w.json("plan.json", { ...w.plan, routes: [{
    id: "Issue", required: true, pages: [1], panels: [{ page: 1, panel: "Special" }],
  }] });
  const draft = await exhibition(report, proofs, assets, plan, 25);
  assert.equal(draft.consumed, 0);
  assert.equal(draft.programState, "required_route_pending");
  assert.deepEqual(draft.stops[0].unresolved, [{ page: 1, reason: "missing_panel_Special" }]);
  await w.json("plan.json", { ...w.plan, routes: [{
    id: "Issue", required: true, pages: [1], panels: [{ page: 2, panel: "Second" }],
  }] });
  await assert.rejects(exhibition(report, proofs, assets, plan, 25), /must be on the route/);
});

test("exhibit envelopes support chronological replay and preserve old archive on write collisions", async t => {
  const w = await exhibitFixture();
  t.after(w.close);
  const early = w.get("early.json");
  const late = w.get("late.json");
  const a = await issueExhibit(w.paths, 24, early);
  const b = await issueExhibit(w.paths, 25, late);
  assert.equal((await verifyExhibit(w.paths, early)).checksum, a.checksum);
  assert.equal((await verifyExhibit(w.paths, late)).checksum, b.checksum);
  const diff = await compareExhibits(early, late);
  assert.equal(diff.before.checksum, a.checksum);
  assert.equal(diff.after.checksum, b.checksum);
  assert.deepEqual(diff.updates.map(x => [x.id, x.before?.reason, x.after?.reason]),
    [["AFirst", "missing_proof_or_asset", "byte_budget"]]);
  assert.deepEqual(diff.media, { released: [], added: [] });
  await assert.rejects(compareExhibits(late, early), /chronological/);
  const old = await readFile(early);
  await assert.rejects(issueExhibit(w.paths, 25, early), /EEXIST/);
  assert.deepEqual(await readFile(early), old);
  await writeFile(w.get("b.bin"), Buffer.alloc(w.primary.length, 90));
  await assert.rejects(verifyExhibit(w.paths, late), /changed/);
});
