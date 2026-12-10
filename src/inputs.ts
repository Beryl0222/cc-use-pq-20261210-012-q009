import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fields, identifier, order, rows } from "./catalogue.js";
import { EditionReader, type Edition } from "./edition.js";
import type { SourceEdition, SourceReceipt } from "./receipts.js";

export async function readBounded(file: string, maximum: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) throw new Error("expected a bounded regular input");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const part = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!part.bytesRead) throw new Error("file changed during read");
      offset += part.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("file changed during read");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function jsonInput(file: string, limit = 2 * 1024 * 1024): Promise<unknown> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(file, limit));
  return JSON.parse(text);
}

async function location(root: string, file: string) {
  const actual = await realpath(resolve(root, file));
  const local = relative(root, actual);
  if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
    throw new Error("source is outside intake directory");
  }
  return actual;
}

function readPath(value: unknown) {
  if (typeof value !== "string" || isAbsolute(value) || value.includes("\0") ||
      value.split(/[\\/]/).some(p => !p || p === "." || p === "..")) throw new Error("invalid local source path");
  return value;
}

export async function sourceFiles(manifest: string) {
  const root = await realpath(dirname(manifest));
  const value = fields(await jsonInput(manifest, 128 * 1024), ["sources"], "source inventory");
  const entries = rows(value.sources, 48, item => {
    const row = fields(item, ["id", "file"], "source");
    return { id: identifier(row.id, "source identity"), file: readPath(row.file) };
  }).sort((a, b) => order(a.id, b.id));
  if (entries.length === 0 || new Set(entries.map(row => row.id)).size !== entries.length) {
    throw new Error("source inventory needs unique source identities");
  }
  const result = new Map<string, string>();
  for (const row of entries) result.set(row.id, await location(root, row.file));
  return result;
}

interface StableAttributes {
  size: bigint;
  mtimeNs: bigint | undefined;
  ctimeNs: bigint | undefined;
}
function unchanged(before: StableAttributes, after: StableAttributes) {
  return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function digestSpan(handle: Awaited<ReturnType<typeof open>>, start: number, end: number) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - start));
  let offset = start;
  while (offset < end) {
    const part = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
    if (!part.bytesRead) throw new Error("input ended during citation read");
    hash.update(buffer.subarray(0, part.bytesRead));
    offset += part.bytesRead;
  }
  return hash.digest("hex");
}

async function streamedReceipt(id: string, file: string, width: number, remaining: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > 8n * 1024n * 1024n) throw new Error("expected bounded regular source");
    if (before.size > BigInt(remaining)) throw new Error("aggregate source budget exceeded");
    const size = Number(before.size);
    const whole = createHash("sha256");
    const ranges: Edition[] = [];
    const parser = new EditionReader(edition => {
      if (ranges.length >= 1024) throw new Error("too many editions");
      ranges.push(edition);
    });
    let problem: string | undefined;
    let length = 0;
    for await (const chunk of handle.createReadStream({ highWaterMark: width, autoClose: false })) {
      if (length + chunk.length > size) throw new Error("file grew during read");
      length += chunk.length;
      whole.update(chunk);
      if (problem === undefined) {
        try {
          parser.push(chunk);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          problem = error.message;
          ranges.length = 0;
        }
      }
    }
    if (length !== size) throw new Error("file shrank during read");
    if (problem === undefined) {
      try {
        parser.finish();
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        problem = error.message;
        ranges.length = 0;
      }
    }
    const editions: SourceEdition[] = [];
    for (const edition of ranges) {
      const checksum = await digestSpan(handle, edition.begin, edition.end);
      editions.push({ source: id, edition, checksum });
    }
    if (!unchanged(before, await handle.stat({ bigint: true }))) throw new Error("source changed during read");
    return { source: id, checksum: whole.digest("hex"), bytes: length, editions,
      ...(problem === undefined ? {} : { problem }) };
  } finally {
    await handle.close();
  }
}

export async function collectSources(manifest: string, width: number) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid chunk width");
  const files = await sourceFiles(manifest);
  let remaining = 32 * 1024 * 1024;
  const sources: SourceReceipt[] = [];
  for (const [id, path] of files) {
    const result = await streamedReceipt(id, path, width, remaining);
    remaining -= result.bytes;
    sources.push(result);
  }
  return sources;
}
