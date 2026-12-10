import assert from "node:assert/strict";
import { test } from "node:test";
import { Markup, type Mark } from "../src/markup.js";

function scan(...chunks: Uint8Array[]) {
  const out: Mark[] = [];
  const input = new Markup(item => out.push(item));
  for (const chunk of chunks) input.push(chunk);
  input.finish();
  return out;
}

test("byte splits preserve quoted delimiters, multibyte text and exact spans", () => {
  const bytes = Buffer.from('<entry id="册&gt;一"><ref lang=\'zh\'>三坊&amp;七巷</ref><media ref="m>v"/></entry>');
  const original = scan(bytes);
  for (let i = 0; i <= bytes.length; i++) {
    assert.deepEqual(scan(bytes.subarray(0, i), bytes.subarray(i)), original);
  }
  assert.deepEqual(scan(...Array.from(bytes, byte => Uint8Array.of(byte))), original);
  const text = original.find(row => row.kind === "text");
  assert.equal(text?.text, "三坊&七巷");
  assert.equal(bytes.subarray(text?.begin, text?.end).toString(), "三坊&amp;七巷");
  assert.equal(original.at(-1)?.end, bytes.length);
});

test("rejects unsupported or incomplete markup without guessing", () => {
  assert.throws(() => scan(Buffer.from('<entry id="one" id="two"/>')), /duplicate/);
  assert.throws(() => scan(Buffer.from("<!DOCTYPE entry>")), /expected local markup/);
  assert.throws(() => scan(Buffer.from("<entry>before &madeup;</entry>")), /unsupported entity/);
  assert.throws(() => scan(Buffer.from("<entry id='unclosed")), /before tag close/);
  assert.throws(() => scan(Buffer.from([0xff])), /UTF-8|encoded data/);
});
