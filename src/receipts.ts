import { createHash } from "node:crypto";
import { EditionReader, type Edition } from "./edition.js";
export interface SourceEdition {
  source: string;
  edition: Edition;
  checksum: string;
}

export function sha(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface SourceReceipt {
  source: string;
  checksum: string;
  bytes: number;
  editions: SourceEdition[];
  problem?: string;
}

export function receipt(source: string, input: Buffer, width: number): SourceReceipt {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid chunk width");
  if (input.length > 8 * 1024 * 1024) throw new Error("source exceeds byte limit");
  const base = { source, checksum: sha(input), bytes: input.length };
  const editions: SourceEdition[] = [];
  const reader = new EditionReader(edition => {
    if (editions.length >= 1024) throw new Error("too many editions");
    editions.push({ source, edition, checksum: sha(input.subarray(edition.begin, edition.end)) });
  });
  try {
    for (let offset = 0; offset < input.length; offset += width) reader.push(input.subarray(offset, offset + width));
    reader.finish();
    return { ...base, editions };
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    return { ...base, editions: [], problem: e.message };
  }
}
