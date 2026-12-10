import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha } from "../src/receipts.js";

export const old = '<article id="Canal" revision="1" received="10" publisher="Council">'
  + '<passage id="Lead" lang="zh">望巷𠀀桥&amp;井</passage>'
  + '<cite passage="Lead" from="1" to="4" media="Primary" alternate="Spare" start="15" stop="25"/>'
  + '</article>';
export const revised = '<article id="Canal" revision="2" received="40" publisher="Council" previous="' + sha(old) + '">'
  + '<passage id="Lead" lang="zh">新志望巷𠀀桥</passage>'
  + '<cite passage="Lead" from="2" to="6" media="Primary" alternate="Spare" start="15" stop="25"/>'
  + '</article>';
export const catalogue = {
  book: "CommunityBook", ownership: [{ article: "Canal", publisher: "Council" }],
  media: [
    { id: "Primary", languages: ["zh"], duration: 60, received: 20, withdrawn: 35,
      available: [{ start: 20, stop: 30 }, { start: 0, stop: 20 }] },
    { id: "Spare", languages: ["zh"], duration: 80, received: 5,
      available: [{ start: 10, stop: 28 }] },
  ],
};
export async function fixture() {
  const path = await mkdtemp(join(tmpdir(), "gazette-"));
  const get = (name: string) => join(path, name);
  const json = (name: string, value: unknown) => writeFile(get(name), JSON.stringify(value));
  await Promise.all([
    writeFile(get("old.xml"), old),
    writeFile(get("revised.xml"), revised),
    json("catalogue.json", catalogue),
    json("sources.json", { sources: [{ id: "Second", file: "revised.xml" }, { id: "First", file: "old.xml" }] }),
  ]);
  return { get, json, inputs: { manifest: get("sources.json"), catalogue: get("catalogue.json"), width: 4096 },
    close: () => rm(path, { recursive: true, force: true }) };
}
