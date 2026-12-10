import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { auditBundle, issueBundle, verifyBundle } from "../src/bundle.js";
import { issue } from "../src/archive.js";
import { sha } from "../src/receipts.js";
import { fixture, old } from "./fixture.js";

test("separate citations to the same medium consume one copy in a signed distribution", async t => {
  const w = await fixture();
  t.after(w.close);
  const slot = '<cite passage="Lead" from="4" to="5" media="Primary" start="22" stop="24"/>';
  await writeFile(w.get("old.xml"), old.replace("</article>", slot + "</article>"));
  const p = w.get("edition.json");
  const out = w.get("bundle.json");
  await issue(w.inputs, 21, p);
  const media = Buffer.from("synthetic recording");
  await writeFile(w.get("video.bin"), media);
  await w.json("assets.json", { assets: [{
    id: "Primary", file: "video.bin", length: media.length, hash: sha(media),
  }] });
  const list = w.get("assets.json");
  const tooSmall = await auditBundle(p, list, media.length - 1);
  assert.equal(tooSmall.bytes, 0);
  assert.equal(tooSmall.deferred[0].reason, "byte_budget");
  const issued = await issueBundle(p, list, media.length, out);
  assert.equal(issued.bundle.bytes, media.length);
  assert.equal(issued.bundle.available.length, 1);
  assert.equal(issued.bundle.available[0].placements.length, 2);
  assert.deepEqual(issued.bundle.deferred, []);
  assert.equal((await verifyBundle(p, list, out)).verified, true);
  await assert.rejects(issueBundle(p, list, media.length, out), /EEXIST/);
  await writeFile(w.get("video.bin"), Buffer.alloc(media.length, 10));
  await assert.rejects(verifyBundle(p, list, out), /differs/);
  const changed = await auditBundle(p, list, media.length);
  assert.equal(changed.deferred[0].reason, "digest_mismatch");
  assert.equal(changed.available.length, 0);
});
