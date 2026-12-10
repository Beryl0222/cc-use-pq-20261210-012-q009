import assert from "node:assert/strict";
import { compare, issue, trace, verify } from "../src/archive.js";
import { fixture, old } from "./fixture.js";
const work = await fixture();
try {
  const first = work.get("early.json");
  const second = work.get("later.json");
  const initial = await issue({ ...work.inputs, width: 1 }, 22, first);
  const later = await issue({ ...work.inputs, width: 9 }, 45, second);
  assert.equal(initial.report.articles[0].outcomes[0].selected, "Primary");
  assert.equal(later.report.articles[0].outcomes[0].selected, "Spare");
  assert.equal((await compare(first, second)).changes[0].reason, "edition_changed");
  assert.equal((await trace(first, work.inputs.manifest, "Canal")).original, old);
  assert.equal((await verify(work.inputs, first)).verified, true);
  assert.equal((await verify(work.inputs, second)).verified, true);
  console.log(JSON.stringify({ book: initial.report.book, editions: [1, 2], verified: true }));
} finally {
  await work.close();
}
