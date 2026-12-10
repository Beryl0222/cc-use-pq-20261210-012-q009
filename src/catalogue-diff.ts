import { digest, readReport, type Report } from "./archive.js";
import { order } from "./catalogue.js";

function differences<T>(first: Iterable<T>, next: Iterable<T>, identity: (row: T) => string) {
  const previous = new Map(Array.from(first, row => [identity(row), row]));
  const current = new Map(Array.from(next, row => [identity(row), row]));
  const known = new Set([...previous.keys(), ...current.keys()]);
  return [...known].sort(order).flatMap(id => {
    const before = previous.get(id) ?? null;
    const after = current.get(id) ?? null;
    return digest(before) === digest(after) ? [] : [{ id, before, after }];
  });
}

function inspectFindings(report: Report) {
  return report.articles.flatMap(article => article.outcomes.map((finding, ordinal) => {
    const { passage, from, to, start, stop, status, selected, review } = finding;
    return { article: article.article, ordinal, passage, from, to, start, stop, status,
      selected: selected ?? null, candidates: review };
  }));
}

export async function explain(before: string, after: string) {
  const prior = await readReport(before);
  const current = await readReport(after);
  const a = prior.report;
  const b = current.report;
  if (a.book !== b.book || a.cutoff > b.cutoff) throw new Error("reports differ by book or are out of order");
  const mediaChanges = differences(inspectFindings(a), inspectFindings(b),
    row => row.article + "/" + row.ordinal);
  const receipts = differences(
    a.receipts.map((row, ordinal) => ({ ...row, ordinal })),
    b.receipts.map((row, ordinal) => ({ ...row, ordinal })),
    row => row.article + "/" + row.revision + "/" + row.source + "/" + row.checksum + "/" + row.ordinal,
  );
  return {
    book: a.book,
    before: { cutoff: a.cutoff, checksum: prior.checksum },
    after: { cutoff: b.cutoff, checksum: current.checksum },
    catalogueChanged: a.catalogue !== b.catalogue,
    sources: differences(a.sources, b.sources, row => row.source),
    receipts,
    mediaChanges,
  };
}
