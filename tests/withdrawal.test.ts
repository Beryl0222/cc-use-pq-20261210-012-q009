import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { issue } from "../src/archive.js";
import { desk } from "../src/copydesk.js";
import { checkPages } from "../src/page-proof.js";
import { exhibition } from "../src/exhibition.js";
import { compareExhibits, issueExhibit, verifyExhibit } from "../src/exhibit-record.js";
import { withdrawalDesk } from "../src/withdrawal.js";
import { sha } from "../src/receipts.js";
import { catalogue, fixture, old } from "./fixture.js";

const placement = { article: "Canal", revision: 1, passage: "Lead", from: 1, to: 4 };

// The default fixture signs off one placement (Lead 1..4) on Primary.  A
// withdrawal can only retract an actual signed placement, so these tests use
// that span and add a distinct replacement page for it.

async function signed(cutoff = 22) {
  const w = await fixture();
  const report = w.get("issued.json");
  const entry = await issue(w.inputs, cutoff, report);
  return { w, report, checksum: entry.checksum };
}

function withdrawal(overrides: Record<string, unknown> = {}) {
  return { id: "Retract", ...placement, editor: "Editor", group: "Editorial",
    received: 23, delivered: true, ...overrides };
}

function replacement(overrides: Record<string, unknown> = {}) {
  return { id: "Replace", withdrawal: "Retract", ...placement, page: 7, panel: "Replacement",
    medium: "Spare", editor: "Curator", group: "Touring", received: 26, delivered: true, ...overrides };
}

async function intake(w: Awaited<ReturnType<typeof signed>>, body: Record<string, unknown>) {
  const path = w.w.get("withdrawals.json");
  await w.w.json("withdrawals.json", { schema: "gazette-withdrawal/1", report: w.checksum, ...body });
  return path;
}

test("an effective withdrawal holds the placement until a different group confirms a replacement", async t => {
  const w = await signed();
  t.after(w.w.close);
  const path = await intake(w, { withdrawals: [withdrawal()], replacements: [replacement()] });
  const before = await withdrawalDesk(w.report, path, 25);
  assert.equal(before.withdrawals[0].status, "held");
  assert.equal(before.withdrawals[0].effective, true);
  assert.deepEqual(before.holds.map(row => row.citation),
    [{ article: "Canal", passage: "Lead", from: 1, to: 4 }]);
  // The replacement arrived after the cutoff, so it must not yet release the hold.
  assert.equal(before.replacements[0].status, "undelivered");
  assert.equal(before.holds[0].replacement, undefined);
  const after = await withdrawalDesk(w.report, path, 26);
  assert.equal(after.withdrawals[0].status, "replacement_confirmed");
  assert.deepEqual(after.replacements.map(row => row.status), ["confirmed"]);
  assert.equal(after.holds[0].replacement?.page, 7);
});

test("undelivered or incomplete withdrawals never release still valid arrangements", async t => {
  const w = await signed();
  t.after(w.w.close);
  const cases: [string, Record<string, unknown>, string][] = [
    ["early", { received: 30 }, "undelivered"],
    ["notsent", { delivered: false }, "undelivered"],
    ["noplacement", { from: 2, to: 3 }, "unknown_placement"],
    ["wrongedition", { revision: 2 }, "edition_mismatch"],
    ["wrongtext", { old: "桥" }, "text_mismatch"],
  ];
  for (const [id, overrides, status] of cases) {
    const path = await intake(w, { withdrawals: [withdrawal({ id, ...overrides })], replacements: [] });
    const ledger = await withdrawalDesk(w.report, path, 25, w.w.inputs.manifest);
    assert.deepEqual(ledger.withdrawals.map(row => [row.id, row.status, row.effective]), [[id, status, false]], id);
    assert.deepEqual(ledger.holds, [], id);
  }
  // A malformed record is reported as incomplete rather than discarding the stream.
  const path = await intake(w, { withdrawals: [{ id: "Broken" }, withdrawal({ id: "Good" })], replacements: [] });
  const ledger = await withdrawalDesk(w.report, path, 25);
  assert.deepEqual(ledger.withdrawals.map(row => [row.id, row.status]),
    [["Broken", "incomplete"], ["Good", "held"]]);
});

test("a replacement needs the exact coordinate, independent group and an effective withdrawal", async t => {
  const w = await signed();
  t.after(w.w.close);
  const base = { withdrawals: [withdrawal()], replacements: [
    replacement({ id: "SameGroup", group: "Editorial" }),
    replacement({ id: "TooEarly", received: 22 }),
    replacement({ id: "WrongSpan", from: 2 }),
    replacement({ id: "Orphan", withdrawal: "Absent" }),
    replacement({ id: "Good" }),
  ] };
  const path = await intake(w, base);
  const ledger = await withdrawalDesk(w.report, path, 30);
  assert.deepEqual(ledger.replacements.map(row => [row.id, row.status]), [
    ["Good", "confirmed"], ["Orphan", "unknown_withdrawal"], ["SameGroup", "same_group"],
    ["TooEarly", "before_withdrawal"], ["WrongSpan", "coordinate_mismatch"],
  ]);
  assert.equal(ledger.holds[0].replacement?.id, "Good");
});

test("a replacement that depends on an ineffective withdrawal cannot release the hold", async t => {
  const w = await signed();
  t.after(w.w.close);
  const path = await intake(w, {
    withdrawals: [withdrawal({ delivered: false })],
    replacements: [replacement()],
  });
  const ledger = await withdrawalDesk(w.report, path, 30);
  assert.equal(ledger.withdrawals[0].status, "undelivered");
  assert.equal(ledger.replacements[0].status, "withdrawal_ineffective");
  assert.deepEqual(ledger.holds, []);
});

test("printed proofs keep their credential while an unprinted held plate is released", async t => {
  const w = await signed();
  t.after(w.w.close);
  const path = await intake(w, { withdrawals: [withdrawal()], replacements: [] });
  const packet = { schema: "gazette-pages/1", book: catalogue.book, report: w.checksum,
    proofs: [{ ...placement, page: 3, panel: "Printed", medium: "Primary", checkedAt: 23 }] };
  const proofs = w.w.get("proofs.json");
  await w.w.json("proofs.json", packet);
  const audit = await checkPages(w.report, proofs, 25, { intake: path });
  assert.deepEqual(audit.audit.map(row => row.code), ["printed_retained"]);
  assert.deepEqual(audit.retained, ["Canal/Lead/1/4"]);
  assert.deepEqual(audit.released, []);
  assert.deepEqual(audit.missing, []);
  assert.equal(audit.pages.length, 0);
  // Without a printed proof the same withdrawal releases the plate.
  await w.w.json("proofs.json", { ...packet, proofs: [{ ...packet.proofs[0], checkedAt: 21 }] });
  const unprinted = await checkPages(w.report, proofs, 25, { intake: path });
  assert.deepEqual(unprinted.released, ["Canal/Lead/1/4"]);
});

test("withdrawal releases the route budget while a confirmed replacement page keeps it serviceable", async t => {
  const w = await signed();
  t.after(w.w.close);
  const primary = Buffer.from("primary-signal");
  const spare = Buffer.from("spare-signal-xx");
  await Promise.all([writeFile(w.w.get("a.bin"), primary), writeFile(w.w.get("b.bin"), spare)]);
  await w.w.json("assets.json", { assets: [
    { id: "Primary", file: "a.bin", length: primary.length, hash: sha(primary) },
    { id: "Spare", file: "b.bin", length: spare.length, hash: sha(spare) },
  ] });
  const proofs = { schema: "gazette-pages/1", book: catalogue.book, report: w.checksum, proofs: [
    { ...placement, page: 1, panel: "First", medium: "Primary", checkedAt: 23 },
    { ...placement, page: 2, panel: "Second", medium: "Spare", checkedAt: 24 },
  ] };
  await w.w.json("proofs.json", proofs);
  const plan = { schema: "gazette-exhibit/1", programme: "Tour", budget: primary.length + spare.length,
    routes: [{ id: "Only", pages: [1], required: true }] };
  await w.w.json("plan.json", plan);
  const pairs = { report: w.report, proofs: w.w.get("proofs.json"), assets: w.w.get("assets.json"),
    plan: w.w.get("plan.json") };
  const path = await intake(w, { withdrawals: [withdrawal()], replacements: [] });
  const planWith = { ...pairs, withdrawals: path };
  const released = await exhibition(pairs.report, pairs.proofs, pairs.assets, pairs.plan, 25,
    { ledger: await withdrawalDesk(w.report, path, 25) });
  assert.equal(released.stops[0].approved, false);
  assert.equal(released.stops[0].unresolved[0].reason, "no_verified_panel");
  assert.equal(released.consumed, 0);
  // The replacement page is a second, separately confirmed page/panel that the
  // route can use instead of the retracted plate.
  const replaced = await intake(w, {
    withdrawals: [withdrawal()],
    replacements: [replacement({ page: 1, panel: "Replacement", medium: "Spare", received: 26 })],
  });
  const serviced = await exhibition(pairs.report, pairs.proofs, pairs.assets, pairs.plan, 26,
    { ledger: await withdrawalDesk(w.report, replaced, 26) });
  assert.equal(serviced.stops[0].approved, true);
  assert.deepEqual(serviced.stops[0].media, ["Spare"]);
  assert.deepEqual(serviced.selection, ["Spare"]);
  void planWith;
});

test("later reissue leaves a previously issued exhibit archive and its old proof packet unchanged", async t => {
  const w = await signed();
  t.after(w.w.close);
  const primary = Buffer.from("primary-signal");
  await writeFile(w.w.get("a.bin"), primary);
  await w.w.json("assets.json", { assets: [
    { id: "Primary", file: "a.bin", length: primary.length, hash: sha(primary) },
  ] });
  const proofs = { schema: "gazette-pages/1", book: catalogue.book, report: w.checksum, proofs: [
    { ...placement, page: 1, panel: "First", medium: "Primary", checkedAt: 23 },
  ] };
  await w.w.json("proofs.json", proofs);
  await w.w.json("plan.json", { schema: "gazette-exhibit/1", programme: "Tour", budget: primary.length,
    routes: [{ id: "Only", pages: [1], required: true }] });
  const pairs = { report: w.report, proofs: w.w.get("proofs.json"), assets: w.w.get("assets.json"),
    plan: w.w.get("plan.json") };
  const early = w.w.get("early.json");
  const late = w.w.get("late.json");
  const original = await issueExhibit(pairs, 24, early);
  const bytes = await readFile(early);
  const proofBytes = await readFile(pairs.proofs);
  const path = await intake(w, { withdrawals: [withdrawal()], replacements: [] });
  const reissued = await issueExhibit({ ...pairs, withdrawals: path }, 26, late);
  assert.equal((await verifyExhibit(pairs, early)).checksum, original.checksum);
  assert.deepEqual(await readFile(early), bytes);
  assert.deepEqual(await readFile(pairs.proofs), proofBytes);
  assert.notEqual(reissued.checksum, original.checksum);
  const diff = await compareExhibits(early, late);
  assert.deepEqual(diff.media, { released: ["Primary"], added: [] });
  await assert.rejects(compareExhibits(late, early), /chronological/);
});

test("the errata stream decides withdrawals independently from correction notices", async t => {
  const w = await signed();
  t.after(w.w.close);
  const { correctionDesk } = await import("../src/errata.js");
  const path = w.w.get("notices.json");
  const notice = { id: "Text", ...placement, old: "巷𠀀桥", proposed: "巷桥", editor: "Editor", received: 24 };
  await w.w.json("notices.json", { schema: "gazette-errata/1", report: w.checksum, reviewers: ["Editor"],
    notices: [notice], reviews: [], withdrawals: [withdrawal({ received: 24 })], replacements: [replacement()] });
  const result = await correctionDesk(w.report, w.w.inputs.manifest, path, 26);
  assert.equal(result.findings[0].reason, "awaiting_review");
  assert.equal(result.withdrawals.withdrawals[0].status, "replacement_confirmed");
  const work = await desk(w.report);
  assert.equal(work.placements.length, 1, "the signed report itself is never rewritten");
  void old;
});
