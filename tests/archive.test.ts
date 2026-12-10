import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { catalogue, fixture, old } from "./fixture.js";
import { issue, preview, trace, verify } from "../src/archive.js";
import { explain } from "../src/catalogue-diff.js";
import { desk } from "../src/copydesk.js";

test("publication desk and media changes use frozen article and receipt windows", async t => {
  const w = await fixture();
  t.after(w.close);
  const earliest = w.get("earliest.json");
  const middle = w.get("middle.json");
  const last = w.get("last.json");
  await issue(w.inputs, 12, earliest);
  await issue(w.inputs, 21, middle);
  await issue(w.inputs, 42, last);
  const promoted = await explain(earliest, middle);
  assert.equal(promoted.mediaChanges.length, 1);
  assert.equal(promoted.mediaChanges[0].before?.selected, "Spare");
  assert.equal(promoted.mediaChanges[0].after?.selected, "Primary");
  assert.deepEqual(promoted.receipts, []);
  const revised = await explain(middle, last);
  assert.equal(revised.mediaChanges[0].after?.selected, "Spare");
  assert.equal(revised.receipts[0].after?.revision, 2);
  assert.equal((await desk(last, "Canal")).placements[0].excerpt, "望巷𠀀桥");
  assert.deepEqual((await desk(last)).pending, []);
  await assert.rejects(desk(last, "Absent"), /missing/);
  await assert.rejects(explain(last, middle), /out of order/);
});

test("rotating the read size is independent of the archive and the witnessed byte spans", async t => {
  const w = await fixture();
  t.after(w.close);
  const initial = w.get("first.json");
  await issue({ ...w.inputs, width: 1 }, 21, initial);
  const evidence = await trace(initial, w.inputs.manifest, "Canal");
  assert.equal(evidence.original, old);
  assert.ok(evidence.excerpts[0].original.startsWith("<cite"));
  assert.equal((await verify(w.inputs, initial)).verified, true);
  const bytes = await readFile(initial);
  await assert.rejects(issue(w.inputs, 45, initial), /EEXIST/);
  assert.deepEqual(await readFile(initial), bytes);
  await writeFile(w.get("old.xml"), old.replace("望巷", "河畔"));
  await assert.rejects(trace(initial, w.inputs.manifest, "Canal"), /changed/);
  await assert.rejects(verify(w.inputs, initial), /changed/);
});

test("damaged sources and exhausted media produce an editing queue that can be reopened", async t => {
  const w = await fixture();
  t.after(w.close);
  await writeFile(w.get("revised.xml"), "<article");
  await w.json("catalogue.json", { ...catalogue,
    media: catalogue.media.map(row => ({ ...row, available: [{ start: 16, stop: 22 }] })) });
  const current = await preview(w.inputs, 42);
  assert.equal(current.articles[0].revision, 1);
  assert.equal(current.sources.find(row => row.source === "Second")?.problem, "markup ended before tag close");
  const path = w.get("desk.json");
  await issue(w.inputs, 42, path);
  const work = await desk(path);
  assert.equal(work.placements.length, 0);
  assert.deepEqual(work.pending[0].attempted, [
    { id: "Primary", status: "withdrawn" }, { id: "Spare", status: "missing_coverage" },
  ]);
  assert.deepEqual(work.totals, [{ reason: "unresolved", count: 1, articles: ["Canal"] }]);
});

test("source-stream receipt captures the same originals at three actual file block sizes", async t => {
  const w = await fixture();
  t.after(w.close);
  for (const add of [false, true]) {
    const normal = old + "\n \t\n";
    const content = add ? normal + "<article" : normal;
    await writeFile(w.get("old.xml"), content);
    const cases = await Promise.all([1, 29, 4096].map(width => preview({ ...w.inputs, width }, 35)));
    const baseline = cases[0];
    assert.deepEqual(cases[1], baseline);
    assert.deepEqual(cases[2], baseline);
    assert.equal(baseline.sources[0].bytes, Buffer.byteLength(content));
    assert.equal(baseline.articles.length, add ? 0 : 1);
    if (add) assert.match(baseline.sources[0].problem ?? "", /tag close/);
    else assert.equal(baseline.articles[0].edition.end, Buffer.byteLength(old));
  }
  await assert.rejects(preview({ ...w.inputs, width: 0 }, 35), /chunk width/);
});

test("an independently received file cannot use another source inventory identifier", async t => {
  const { symlink } = await import("node:fs/promises");
  const w = await fixture();
  t.after(w.close);
  await w.json("sources.json", { sources: [{ id: "Same", file: "old.xml" }, { id: "Same", file: "revised.xml" }] });
  await assert.rejects(preview(w.inputs, 42), /unique source/);
  await w.json("sources.json", { sources: [{ id: "Escape", file: "../other" }] });
  await assert.rejects(preview(w.inputs, 42), /invalid local/);
  await symlink("/etc/hosts", w.get("link.xml"));
  await w.json("sources.json", { sources: [{ id: "Escape", file: "link.xml" }] });
  await assert.rejects(preview(w.inputs, 42), /outside intake/);
  await w.json("sources.json", { sources: [{ id: "Valid", file: "old.xml" }] });
  assert.equal((await preview(w.inputs, 42)).articles[0].revision, 1);
});
