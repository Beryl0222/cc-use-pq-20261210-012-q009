import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { digest, issue, verify } from "../src/archive.js";
import { correctionDesk } from "../src/errata.js";
import { fixture, old } from "./fixture.js";

const notice = { id: "Correction", article: "Canal", revision: 1, passage: "Lead", from: 2, to: 3,
  old: "𠀀", proposed: "河", editor: "Editor", received: 25 };

test("corrected text checks original codepoints and requires independent same-content review", async t => {
  const w = await fixture();
  t.after(w.close);
  const source = w.inputs.manifest;
  const archive = w.get("issued.json");
  const { checksum } = await issue(w.inputs, 22, archive);
  const path = w.get("notices.json");
  const read = (time: number) => correctionDesk(archive, source, path, time);
  const wrongReview = { notice: notice.id, editor: "Verifier", observed: 27, decision: "support", content: "0".repeat(64) };
  const ownReview = { ...wrongReview, editor: "Editor", content: digest(notice) };
  const independent = { ...ownReview, editor: "Verifier", observed: 30 };
  const negative = { ...independent, editor: "Second", observed: 35, decision: "dispute" };
  await w.json("notices.json", { schema: "gazette-errata/1", report: checksum,
    reviewers: ["Editor", "Verifier", "Second"], notices: [notice, notice],
    reviews: [wrongReview, ownReview, independent, negative] });
  const early = await read(24);
  assert.deepEqual(early.findings, []);
  assert.deepEqual(early.unknownReviews, []);
  const midway = await read(28);
  assert.equal(midway.findings[0].reason, "awaiting_review");
  assert.deepEqual(midway.findings[0].verifiedBy, []);
  const positive = await read(30);
  assert.equal(positive.findings[0].reason, "ready_for_edit");
  assert.deepEqual(positive.findings[0].verifiedBy?.map(row => row.editor), ["Verifier"]);
  assert.deepEqual(positive.findings[0].affectedCitations, [{ from: 1, to: 4, media: "Primary" }]);
  const late = await read(35);
  assert.equal(late.findings[0].reason, "review_disputed");
  assert.equal(late.findings[0].verifiedBy?.length, 2);
  assert.equal((await verify(w.inputs, archive)).verified, true);
});

test("wrong edition and changed original content cannot claim a reviewed correction", async t => {
  const w = await fixture();
  t.after(w.close);
  const archive = w.get("issued.json");
  const { checksum } = await issue(w.inputs, 22, archive);
  const path = w.get("notices.json");
  const read = () => correctionDesk(archive, w.inputs.manifest, path, 45);
  const record = { schema: "gazette-errata/1", report: checksum, reviewers: [], reviews: [] };
  await w.json("notices.json", { ...record, notices: [notice, { ...notice, proposed: "灯" }] });
  assert.equal((await read()).findings[0].reason, "notice_disputed");
  await w.json("notices.json", { ...record, notices: [
    { ...notice, id: "Edition", revision: 2 }, { ...notice, id: "Text", old: "桥" }, notice,
  ] });
  assert.deepEqual((await read()).findings.map(row => [row.id, row.reason]), [
    ["Correction", "awaiting_review"], ["Edition", "edition_mismatch"], ["Text", "text_mismatch"],
  ]);
  await writeFile(w.get("old.xml"), old.replace("望", "向"));
  await assert.rejects(read, /source changed/);
  await w.json("notices.json", { ...record, report: "a".repeat(64), notices: [notice] });
  await assert.rejects(read, /another report/);
});
