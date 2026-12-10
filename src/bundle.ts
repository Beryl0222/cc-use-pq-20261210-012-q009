import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { digest } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { desk } from "./copydesk.js";
import { jsonInput } from "./inputs.js";

interface Asset {
  id: string;
  file: string;
  hash: string;
  length: number;
}

const perAsset = 96 * 1024 * 1024;

function localFile(value: unknown) {
  if (typeof value !== "string" || isAbsolute(value) || value.includes("\0") ||
      value.split(/[\\/]/).some(part => !part || part === "." || part === "..")) throw new Error("invalid asset path");
  return value;
}

function checksum(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid " + field);
  return value;
}

async function assetIndex(path: string) {
  const record = fields(await jsonInput(path), ["assets"], "asset inventory");
  const entries = rows(record.assets, 4000, raw => {
    const item = fields(raw, ["id", "file", "hash", "length"], "asset");
    return { id: identifier(item.id, "asset"), file: localFile(item.file),
      hash: checksum(item.hash, "asset digest"), length: integer(item.length, "asset length", 0, perAsset) };
  });
  const result = new Map(entries.map(item => [item.id, item]));
  if (result.size !== entries.length) throw new Error("duplicate asset");
  return result;
}

async function checkAsset(root: string, asset: Asset) {
  let file: string;
  try {
    file = await realpath(resolve(root, asset.file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "file_missing";
    throw error;
  }
  const inside = relative(root, file);
  if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) {
    throw new Error("asset is outside inventory");
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return "not_regular";
    if (before.size !== BigInt(asset.length)) return "length_mismatch";
    const hash = createHash("sha256");
    let count = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      count += chunk.length;
      if (count > asset.length) return "length_mismatch";
      hash.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("asset changed during read");
    }
    if (count !== asset.length) return "length_mismatch";
    return hash.digest("hex") === asset.hash ? "verified" : "digest_mismatch";
  } finally {
    await handle.close();
  }
}

export async function auditBundle(report: string, inventory: string, maximumBytes: number,
  extra: readonly string[] = []) {
  integer(maximumBytes, "bundle byte budget", 0, 512 * 1024 * 1024);
  const placements = await desk(report);
  const assets = await assetIndex(inventory);
  const directory = await realpath(dirname(inventory));
  const demanded = new Map<string, typeof placements.placements>();
  for (const item of placements.placements) {
    const current = demanded.get(item.medium) ?? [];
    current.push(item);
    demanded.set(item.medium, current);
  }
  // Additional media (for example a replacement page confirmed outside the
  // signed report) must be audited even though no signed placement names them.
  for (const id of extra) if (!demanded.has(id)) demanded.set(id, []);
  const available = [];
  const deferred = [];
  let bytes = 0;
  for (const [id, group] of [...demanded].sort(([a], [b]) => order(a, b))) {
    const asset = assets.get(id);
    const finding = { medium: id, placements: group.map(({ article, passage, from, to }) => ({ article, passage, from, to })) };
    if (!asset) {
      deferred.push({ ...finding, reason: "not_listed" });
      continue;
    }
    if (asset.length > maximumBytes - bytes) {
      deferred.push({ ...finding, reason: "byte_budget" });
      continue;
    }
    const state = await checkAsset(directory, asset);
    if (state !== "verified") {
      deferred.push({ ...finding, reason: state });
      continue;
    }
    bytes += asset.length;
    available.push({ ...finding, length: asset.length, checksum: asset.hash });
  }
  return { schema: "gazette-bundle/1", report: placements.checksum, maximumBytes, bytes, available, deferred };
}

export async function issueBundle(report: string, inventory: string, maximumBytes: number, output: string) {
  const bundle = await auditBundle(report, inventory, maximumBytes);
  const envelope = { checksum: digest(bundle), bundle };
  const temp = join(dirname(output), "." + basename(output) + "." + randomUUID());
  const stream = await open(temp, "wx", 0o600);
  try {
    try {
      await stream.writeFile(JSON.stringify(envelope) + "\n");
      await stream.sync();
    } finally {
      await stream.close();
    }
    await link(temp, output);
  } finally {
    await unlink(temp);
  }
  return envelope;
}

export async function verifyBundle(report: string, inventory: string, output: string) {
  const saved = fields(await jsonInput(output, 16 * 1024 * 1024), ["checksum", "bundle"], "bundle envelope");
  const bundle = fields(saved.bundle, ["schema", "report", "maximumBytes", "bytes", "available", "deferred"], "bundle");
  if (bundle.schema !== "gazette-bundle/1" || checksum(saved.checksum, "bundle digest") !== digest(bundle)) {
    throw new Error("invalid saved bundle");
  }
  const maximum = integer(bundle.maximumBytes, "bundle byte budget", 0, 512 * 1024 * 1024);
  if (digest(await auditBundle(report, inventory, maximum)) !== saved.checksum) throw new Error("bundle differs");
  return { verified: true, checksum: saved.checksum };
}
