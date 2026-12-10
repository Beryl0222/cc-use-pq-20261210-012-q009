import { randomUUID } from "node:crypto";
import { open, link, unlink } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { fields, identifier, integer, order, readRules } from "./catalogue.js";
import { reconstruct } from "./history.js";
import { collectSources, jsonInput, readBounded, sourceFiles } from "./inputs.js";
import { sha } from "./receipts.js";
import { review } from "./review.js";

export interface Inputs {
  manifest: string;
  catalogue: string;
  width: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => order(a, b))
    .map(([key, val]) => JSON.stringify(key) + ":" + canonical(val)).join(",") + "}";
}

export const digest = (value: unknown) => sha(canonical(value));

export async function preview(input: Inputs, cutoff: number) {
  integer(cutoff, "cutoff");
  const rules = readRules(await jsonInput(input.catalogue));
  const sources = await collectSources(input.manifest, input.width);
  const material = reconstruct(sources, rules.ownership, cutoff);
  const media = new Map(rules.media.map(row => [row.id, row]));
  const articles = material.editions.map(item => review(item, media, cutoff));
  return {
    schema: "gazette-review/1",
    book: rules.book,
    cutoff,
    catalogue: digest(rules),
    sources: sources.map(({ editions: _editions, ...rest }) => rest),
    receipts: material.decisions,
    articles,
  };
}

export type Report = Awaited<ReturnType<typeof preview>>;

export async function writeNew(file: string, value: unknown) {
  const pending = join(dirname(file), "." + basename(file) + "." + randomUUID());
  const handle = await open(pending, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(pending, file);
  } finally {
    await unlink(pending);
  }
}

export async function issue(input: Inputs, cutoff: number, destination: string) {
  const report = await preview(input, cutoff);
  const result = { checksum: digest(report), report };
  await writeNew(destination, result);
  return result;
}

export async function readReport(file: string) {
  const decoded = fields(await jsonInput(file, 32 * 1024 * 1024), ["checksum", "report"], "archive");
  if (decoded.checksum !== digest(decoded.report)) throw new Error("archive checksum mismatch");
  const report = fields(decoded.report, ["schema", "book", "cutoff", "catalogue", "sources", "receipts", "articles"], "report");
  if (report.schema !== "gazette-review/1" || !Array.isArray(report.sources) || !Array.isArray(report.articles)
      || !Array.isArray(report.receipts)) throw new Error("invalid report content");
  identifier(report.book, "book");
  integer(report.cutoff, "cutoff");
  return { checksum: decoded.checksum as string, report: report as unknown as Report };
}

export async function verify(input: Inputs, file: string) {
  const { checksum, report } = await readReport(file);
  const observed = await preview(input, report.cutoff);
  if (observed.catalogue !== report.catalogue) throw new Error("catalogue changed");
  if (digest(observed.sources) !== digest(report.sources)) throw new Error("source inventory changed");
  if (digest(observed) !== checksum) throw new Error("review decisions changed");
  return { checksum, verified: true, cutoff: report.cutoff };
}

export async function trace(file: string, manifest: string, article: string) {
  const { checksum, report } = await readReport(file);
  const entry = report.articles.find(row => row.article === article);
  if (!entry) throw new Error("article is absent from report");
  const sources = await sourceFiles(manifest);
  const path = sources.get(entry.source);
  const reference = report.sources.find(row => row.source === entry.source);
  if (!path || !reference) throw new Error("article source is absent");
  const bytes = await readBounded(path, 8 * 1024 * 1024);
  if (bytes.length !== reference.bytes || sha(bytes) !== reference.checksum) throw new Error("article source changed");
  const start = integer(entry.edition.begin, "edition start", 0, bytes.length - 1);
  const end = integer(entry.edition.end, "edition end", start + 1, bytes.length);
  const content = bytes.subarray(start, end);
  if (sha(content) !== entry.edition.checksum) throw new Error("edition checksum mismatch");
  const excerpts = entry.outcomes.map(row => {
    const begin = integer(row.location.begin, "citation start", start, end - 1);
    const stop = integer(row.location.end, "citation end", begin + 1, end);
    return { ...row.location, passage: row.passage, original: bytes.subarray(begin, stop).toString("utf-8") };
  });
  return { checksum, entry, original: content.toString("utf-8"), excerpts };
}

export async function compare(before: string, after: string) {
  const prev = await readReport(before);
  const next = await readReport(after);
  if (prev.report.book !== next.report.book || prev.report.cutoff > next.report.cutoff) {
    throw new Error("reports differ by book or are out of order");
  }
  const old = new Map(prev.report.articles.map(item => [item.article, item]));
  const later = new Map(next.report.articles.map(item => [item.article, item]));
  const changes = [...new Set([...old.keys(), ...later.keys()])].sort(order).flatMap(id => {
    const a = old.get(id) ?? null;
    const b = later.get(id) ?? null;
    if (digest(a) === digest(b)) return [];
    return [{ article: id, from: a, to: b, reason: !a ? "added" : !b ? "absent" :
      a.edition.checksum !== b.edition.checksum ? "edition_changed" : "media_review_changed" }];
  });
  return { earlier: prev.report.cutoff, later: next.report.cutoff, changes };
}
