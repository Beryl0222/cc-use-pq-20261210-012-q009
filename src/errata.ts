import { digest, readReport, trace } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { jsonInput } from "./inputs.js";
import { evaluateWithdrawals } from "./withdrawal.js";

interface Erratum {
  id: string;
  article: string;
  revision: number;
  passage: string;
  from: number;
  to: number;
  old: string;
  proposed: string;
  editor: string;
  received: number;
}
interface Review {
  notice: string;
  editor: string;
  observed: number;
  decision: "support" | "dispute";
  content: string;
}

function text(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096 || value.includes("\0")) {
    throw new Error("invalid " + label);
  }
  return value;
}

function parseNotice(value: unknown): Erratum {
  const row = fields(value, ["id", "article", "revision", "passage", "from", "to",
    "old", "proposed", "editor", "received"], "notice");
  const from = integer(row.from, "start");
  const before = text(row.old, "stated original");
  const proposed = text(row.proposed, "proposed text");
  if (proposed === before) throw new Error("notice does not change text");
  return {
    id: identifier(row.id, "notice"), article: identifier(row.article, "article"),
    revision: integer(row.revision, "edition", 1), passage: identifier(row.passage, "passage"),
    from, to: integer(row.to, "end", from + 1), old: before, proposed,
    editor: identifier(row.editor, "editor"), received: integer(row.received, "notice receipt"),
  };
}

function parseReview(value: unknown): Review {
  const row = fields(value, ["notice", "editor", "observed", "decision", "content"], "editor review");
  if (row.decision !== "support" && row.decision !== "dispute") throw new Error("invalid reviewer decision");
  if (typeof row.content !== "string" || !/^[a-f0-9]{64}$/.test(row.content)) {
    throw new Error("invalid notice fingerprint");
  }
  return { notice: identifier(row.notice, "notice"), editor: identifier(row.editor, "reviewer"),
    observed: integer(row.observed, "review receipt"), decision: row.decision, content: row.content };
}

function append<T>(map: Map<string, T[]>, id: string, value: T) {
  const existing = map.get(id) ?? [];
  existing.push(value);
  map.set(id, existing);
}

function coordinate(notice: Erratum) {
  return notice.article + "/" + notice.revision + "/" + notice.passage;
}

async function currentText(archive: string, manifest: string, article: string, passage: string) {
  const material = await trace(archive, manifest, article);
  const rule = material.entry.passages.find(p => p.id === passage);
  if (!rule) return null;
  const offset = rule.begin - material.entry.edition.begin;
  const stop = rule.end - material.entry.edition.begin;
  const raw = Buffer.from(material.original).subarray(offset, stop);
  const { Markup } = await import("./markup.js");
  let text = "";
  const reader = new Markup(mark => {
    if (mark.kind === "text") text += mark.text;
  });
  reader.push(raw);
  reader.finish();
  return Array.from(text);
}

export async function correctionDesk(archive: string, manifest: string, input: string, cutoff: number) {
  const { checksum, report } = await readReport(archive);
  integer(cutoff, "notice cutoff", report.cutoff);
  // Withdrawals and replacement pages travel in the same independent intake but
  // are decided separately from proofreading notices: a withdrawal or a new
  // confirmation never rewrites a correction notice and vice versa.
  const document = await jsonInput(input);
  const value = fields(document, ["schema", "report", "reviewers", "notices", "reviews",
    "withdrawals", "replacements"], "corrections");
  if (value.schema !== "gazette-errata/1" || value.report !== checksum) throw new Error("corrections refer to another report");
  const reviewers = rows(value.reviewers, 400, item => identifier(item, "reviewer"));
  const validEditors = new Set(reviewers);
  if (validEditors.size !== reviewers.length) throw new Error("duplicate reviewer");
  const notices = rows(value.notices, 5000, parseNotice).filter(item => item.received <= cutoff);
  const reviews = rows(value.reviews, 20_000, parseReview).filter(item => item.observed <= cutoff);
  const archiveArticles = new Map(report.articles.map(article => [article.article, article]));
  const duplicates = new Map<string, Erratum[]>();
  const reviewIndex = new Map<string, Review[]>();
  for (const item of notices) append(duplicates, item.id, item);
  for (const item of reviews) append(reviewIndex, item.notice, item);
  const findings = [];
  const texts = new Map<string, string[] | null>();
  for (const [id, group] of [...duplicates].sort(([a], [b]) => order(a, b))) {
    const unique = [...new Map(group.map(item => [digest(item), item]))];
    if (unique.length > 1) {
      findings.push({ id, reason: "notice_disputed", notices: unique.map(([, row]) => row) });
      continue;
    }
    const [fingerprint, notice] = unique[0];
    const article = archiveArticles.get(notice.article);
    if (!article || article.revision !== notice.revision || notice.received < report.cutoff) {
      findings.push({ id, notice, reason: "edition_mismatch" });
      continue;
    }
    const location = coordinate(notice);
    if (!texts.has(location)) texts.set(location, await currentText(archive, manifest, notice.article, notice.passage));
    const source = texts.get(location);
    if (!source || notice.to > source.length || source.slice(notice.from, notice.to).join("") !== notice.old) {
      findings.push({ id, notice, reason: "text_mismatch" });
      continue;
    }
    const acceptable = (reviewIndex.get(id) ?? []).filter(row => row.editor !== notice.editor
      && validEditors.has(row.editor) && row.observed >= notice.received && row.content === fingerprint)
      .sort((a, b) => order(a.editor, b.editor) || a.observed - b.observed || order(a.decision, b.decision));
    const overlaps = article.outcomes.filter(row => row.passage === notice.passage &&
      row.from < notice.to && notice.from < row.to).map(row => ({ from: row.from, to: row.to, media: row.selected ?? null }));
    const reason = acceptable.some(row => row.decision === "dispute") ? "review_disputed"
      : acceptable.some(row => row.decision === "support") ? "ready_for_edit" : "awaiting_review";
    findings.push({ id, notice, fingerprint, reason, verifiedBy: acceptable, affectedCitations: overlaps });
  }
  const unknownReviews = reviews.filter(row => !duplicates.has(row.notice))
    .sort((a, b) => order(a.notice, b.notice) || order(a.editor, b.editor) || a.observed - b.observed);
  const withdrawals = await evaluateWithdrawals(report, checksum, value, cutoff,
    (article, passage) => currentText(archive, manifest, article, passage));
  return { book: report.book, report: checksum, cutoff, findings, unknownReviews, withdrawals };
}
