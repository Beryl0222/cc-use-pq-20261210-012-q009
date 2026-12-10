import type { SourceEdition, SourceReceipt } from "./receipts.js";

export interface Ownership {
  readonly article: string;
  readonly publisher: string;
}

export interface IntakeDecision {
  source: string;
  article: string;
  revision: number;
  checksum: string;
  status: "adopted" | "repeat" | "disputed" | "unauthorized" | "gap" | "wrong_predecessor" | "time_reversed";
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function reconstruct(sources: readonly SourceReceipt[], owners: readonly Ownership[], cutoff: number) {
  const authority = new Map(owners.map(item => [item.article, item.publisher]));
  if (authority.size !== owners.length) throw new Error("duplicate article assignment");
  const decisions: IntakeDecision[] = [];
  const histories = new Map<string, SourceEdition[]>();
  const events = sources.flatMap(source => source.editions)
    .filter(row => row.edition.received <= cutoff)
    .sort((a, b) => compare(a.edition.article, b.edition.article)
      || a.edition.revision - b.edition.revision || compare(a.source, b.source)
      || a.edition.begin - b.edition.begin);
  const revisions = new Map<string, SourceEdition[]>();
  function decide(row: SourceEdition, status: IntakeDecision["status"]) {
    decisions.push({ source: row.source, article: row.edition.article, revision: row.edition.revision,
      checksum: row.checksum, status });
  }
  for (const row of events) {
    const part = row.edition;
    if (authority.get(part.article) !== part.publisher) {
      decide(row, "unauthorized");
      continue;
    }
    const id = part.article + "/" + part.revision;
    const alternatives = revisions.get(id) ?? [];
    alternatives.push(row);
    revisions.set(id, alternatives);
  }
  for (const alternatives of revisions.values()) {
    const [first, ...rest] = alternatives;
    if (rest.some(row => row.checksum !== first.checksum)) {
      for (const row of alternatives) decide(row, "disputed");
      continue;
    }
    const part = first.edition;
    const series = histories.get(part.article) ?? [];
    const last = series.at(-1);
    let status: IntakeDecision["status"];
    if (part.revision !== series.length + 1) status = "gap";
    else if (part.previous !== last?.checksum) status = "wrong_predecessor";
    else if (last && part.received < last.edition.received) status = "time_reversed";
    else {
      status = "adopted";
      series.push(first);
      histories.set(part.article, series);
    }
    decide(first, status);
    for (const repeat of rest) decide(repeat, "repeat");
  }
  return { editions: [...histories.values()].map(rows => rows.at(-1)!), decisions };
}
