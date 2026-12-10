import { readReport, trace, type Report } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { splitReport } from "./copydesk.js";
import { jsonInput } from "./inputs.js";
import { Markup } from "./markup.js";

/**
 * Withdrawal and re-confirmation desk.
 *
 * A withdrawal retracts one already issued placement (an article passage span
 * that the signed report released).  It is only effective when it was actually
 * delivered before the cutoff and when it is complete: it must name a placement
 * that exists in the signed report, the same edition, and (when stated) the
 * exact original text.  An undelivered or incomplete withdrawal therefore never
 * releases a still valid arrangement.
 *
 * A replacement page is a separate event.  It must refer to an effective
 * withdrawal, arrive no earlier than that withdrawal, and be confirmed by a
 * different group.  The replacement does not mutate the signed report or any
 * already issued proof packet: it only supplies an additional page/panel that
 * the exhibition desk may use instead of the retracted plate.
 */

export interface CitationRef {
  article: string;
  passage: string;
  from: number;
  to: number;
}

export interface ReplacementRef {
  id: string;
  page: number;
  panel: string;
  medium: string;
  at: number;
  editor: string;
  group: string;
}

export interface Hold {
  id: string;
  citation: CitationRef;
  at: number;
  editor: string;
  group: string;
  page?: number;
  panel?: string;
  medium?: string;
  replacement?: ReplacementRef;
}

export type WithdrawalStatus =
  | "held"
  | "replacement_confirmed"
  | "undelivered"
  | "incomplete"
  | "unknown_article"
  | "edition_mismatch"
  | "unknown_placement"
  | "text_mismatch"
  | "duplicate";

export type ReplacementStatus =
  | "confirmed"
  | "unknown_withdrawal"
  | "withdrawal_ineffective"
  | "undelivered"
  | "incomplete"
  | "before_withdrawal"
  | "same_group"
  | "coordinate_mismatch"
  | "duplicate"
  | "superseded";

export interface WithdrawalFinding {
  id: string;
  status: WithdrawalStatus;
  effective: boolean;
  withdrawal: Record<string, unknown> | null;
  replacement: ReplacementRef | null;
  reason?: string;
}

export interface ReplacementFinding {
  id: string;
  status: ReplacementStatus;
  replacement: Record<string, unknown> | null;
  withdrawal: string;
  reason?: string;
}

export interface WithdrawalLedger {
  schema: "gazette-withdrawal-ledger/1";
  book: string;
  report: string;
  cutoff: number;
  withdrawals: WithdrawalFinding[];
  replacements: ReplacementFinding[];
  holds: Hold[];
}

interface ParsedWithdrawal {
  id: string;
  article: string;
  revision: number;
  passage: string;
  from: number;
  to: number;
  old?: string;
  editor: string;
  group: string;
  received: number;
  delivered: boolean;
  page?: number;
  panel?: string;
  medium?: string;
  raw: Record<string, unknown>;
}

interface ParsedReplacement {
  id: string;
  withdrawal: string;
  article?: string;
  revision?: number;
  passage?: string;
  from?: number;
  to?: number;
  page: number;
  panel: string;
  medium: string;
  editor: string;
  group: string;
  received: number;
  delivered: boolean;
  raw: Record<string, unknown>;
}

function text(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096 || value.includes("\0")) {
    throw new Error("invalid " + label);
  }
  return value;
}

function flag(value: unknown, label: string) {
  if (value !== undefined && typeof value !== "boolean") throw new Error("invalid " + label);
  return value !== false;
}

function group(value: Record<string, unknown>, editor: string) {
  return value.group === undefined ? editor : identifier(value.group, "group");
}

function parseWithdrawal(value: unknown): ParsedWithdrawal {
  const row = fields(value, ["id", "article", "revision", "passage", "from", "to", "old",
    "editor", "group", "received", "delivered", "page", "panel", "medium", "reason"], "withdrawal");
  const from = integer(row.from, "withdrawal start");
  const editor = identifier(row.editor, "withdrawal editor");
  const result: ParsedWithdrawal = {
    id: identifier(row.id, "withdrawal"), article: identifier(row.article, "article"),
    revision: integer(row.revision, "edition", 1), passage: identifier(row.passage, "passage"),
    from, to: integer(row.to, "withdrawal end", from + 1), editor, group: group(row, editor),
    received: integer(row.received, "withdrawal receipt"), delivered: flag(row.delivered, "delivery"),
    raw: row,
  };
  if (row.old !== undefined) result.old = text(row.old, "withdrawn original");
  if (row.page !== undefined) result.page = integer(row.page, "page", 1, 50_000);
  if (row.panel !== undefined) result.panel = identifier(row.panel, "panel");
  if (row.medium !== undefined) result.medium = identifier(row.medium, "medium");
  if (result.panel !== undefined && result.page === undefined) throw new Error("panel needs a page");
  if (result.medium !== undefined && (result.page === undefined || result.panel === undefined)) {
    throw new Error("medium needs a page and panel");
  }
  return result;
}

function parseReplacement(value: unknown): ParsedReplacement {
  const row = fields(value, ["id", "withdrawal", "article", "revision", "passage", "from", "to",
    "page", "panel", "medium", "editor", "group", "received", "delivered"], "replacement page");
  const editor = identifier(row.editor, "replacement editor");
  const from = row.from === undefined ? undefined : integer(row.from, "replacement start");
  const result: ParsedReplacement = {
    id: identifier(row.id, "replacement"), withdrawal: identifier(row.withdrawal, "withdrawal"),
    page: integer(row.page, "page", 1, 50_000), panel: identifier(row.panel, "panel"),
    medium: identifier(row.medium, "medium"), editor, group: group(row, editor),
    received: integer(row.received, "replacement receipt"), delivered: flag(row.delivered, "delivery"),
    raw: row,
  };
  if (row.article !== undefined) result.article = identifier(row.article, "article");
  if (row.revision !== undefined) result.revision = integer(row.revision, "edition", 1);
  if (row.passage !== undefined) result.passage = identifier(row.passage, "passage");
  if (from !== undefined) {
    result.from = from;
    result.to = integer(row.to, "replacement end", from + 1);
  } else if (row.to !== undefined) {
    throw new Error("replacement end needs a start");
  }
  return result;
}

function attempt<T>(read: (value: unknown) => T, value: unknown): { ok: true; value: T } | { ok: false; message: string } {
  try {
    return { ok: true, value: read(value) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "invalid record" };
  }
}

function groupById<T extends { id: string }>(items: T[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const existing = groups.get(item.id) ?? [];
    existing.push(item);
    groups.set(item.id, existing);
  }
  return groups;
}

function duplicate(a: Record<string, unknown>, b: Record<string, unknown>) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function citationOf(row: ParsedWithdrawal): CitationRef {
  return { article: row.article, passage: row.passage, from: row.from, to: row.to };
}

export function holdKey(citation: CitationRef) {
  return [citation.article, citation.passage, citation.from, citation.to].join("/");
}

function placementIndex(report: Report) {
  return new Map(splitReport(report).placements.map(row =>
    [[row.article, row.revision, row.passage, row.from, row.to].join("/"), row]));
}

export type TextAt = (article: string, passage: string) => Promise<string[] | null>;

/**
 * Evaluate independent withdrawal and replacement records against one signed
 * report.  `input` is the raw object that carries the optional
 * `withdrawals`/`replacements` arrays (a standalone gazette-withdrawal/1
 * document or the same keys embedded in gazette-errata/1).
 */
export async function evaluateWithdrawals(report: Report, checksum: string, input: Record<string, unknown>,
  cutoff: number, textAt?: TextAt): Promise<WithdrawalLedger> {
  integer(cutoff, "withdrawal cutoff");
  const rawWithdrawals = input.withdrawals === undefined ? [] : rows(input.withdrawals, 5000, item => item);
  const rawReplacements = input.replacements === undefined ? [] : rows(input.replacements, 5000, item => item);
  const placements = placementIndex(report);
  const withdrawals: WithdrawalFinding[] = [];
  const replacements: ReplacementFinding[] = [];
  const effective = new Map<string, { row: ParsedWithdrawal; citation: CitationRef }>();

  const parsedWithdrawals: ParsedWithdrawal[] = [];
  const withdrawalGroups = new Map<string, unknown[]>();
  for (const raw of rawWithdrawals) {
    const identity = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).id : undefined;
    const id = typeof identity === "string" ? identity : "";
    const list = withdrawalGroups.get(id) ?? [];
    list.push(raw);
    withdrawalGroups.set(id, list);
  }
  for (const [id, groupRows] of withdrawalGroups) {
    if (id && groupRows.length > 1 && !groupRows.every(row => duplicate(row as Record<string, unknown>, groupRows[0] as Record<string, unknown>))) {
      for (const _ of groupRows) withdrawals.push({ id, status: "duplicate", effective: false,
        withdrawal: null, replacement: null, reason: "withdrawal id carries conflicting records" });
      continue;
    }
    const raw = groupRows[0];
    const attemptResult = attempt(parseWithdrawal, raw);
    if (!attemptResult.ok) {
      withdrawals.push({ id: id || "", status: "incomplete", effective: false, withdrawal: null,
        replacement: null, reason: attemptResult.message });
      continue;
    }
    parsedWithdrawals.push(attemptResult.value);
  }

  parsedWithdrawals.sort((a, b) => order(a.id, b.id));
  for (const row of parsedWithdrawals) {
    if (!row.delivered || row.received > cutoff) {
      withdrawals.push({ id: row.id, status: "undelivered", effective: false,
        withdrawal: row.raw, replacement: null, reason: "withdrawal was not delivered before the cutoff" });
      continue;
    }
    const article = report.articles.find(item => item.article === row.article);
    if (!article) {
      withdrawals.push({ id: row.id, status: "unknown_article", effective: false,
        withdrawal: row.raw, replacement: null });
      continue;
    }
    if (article.revision !== row.revision) {
      withdrawals.push({ id: row.id, status: "edition_mismatch", effective: false,
        withdrawal: row.raw, replacement: null });
      continue;
    }
    const location = [row.article, row.revision, row.passage, row.from, row.to].join("/");
    if (!placements.has(location)) {
      withdrawals.push({ id: row.id, status: "unknown_placement", effective: false,
        withdrawal: row.raw, replacement: null, reason: "no signed placement matches this span" });
      continue;
    }
    if (row.old !== undefined) {
      if (!textAt) {
        withdrawals.push({ id: row.id, status: "incomplete", effective: false,
          withdrawal: row.raw, replacement: null, reason: "stated original needs the intake manifest" });
        continue;
      }
      const glyphs = await textAt(row.article, row.passage);
      // Text coordinates are Unicode code points of the whole passage; the
      // shredded intake stream delivers the same range one chunk at a time.
      if (!glyphs || row.to > glyphs.length || glyphs.slice(row.from, row.to).join("") !== row.old) {
        withdrawals.push({ id: row.id, status: "text_mismatch", effective: false,
          withdrawal: row.raw, replacement: null });
        continue;
      }
    }
    effective.set(row.id, { row, citation: citationOf(row) });
    withdrawals.push({ id: row.id, status: "held", effective: true,
      withdrawal: row.raw, replacement: null });
  }

  const parsedReplacements: ParsedReplacement[] = [];
  const replacementGroups = new Map<string, unknown[]>();
  for (const raw of rawReplacements) {
    const identity = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).id : undefined;
    const id = typeof identity === "string" ? identity : "";
    const list = replacementGroups.get(id) ?? [];
    list.push(raw);
    replacementGroups.set(id, list);
  }
  for (const [id, groupRows] of replacementGroups) {
    if (id && groupRows.length > 1 && !groupRows.every(row => duplicate(row as Record<string, unknown>, groupRows[0] as Record<string, unknown>))) {
      for (const _ of groupRows) replacements.push({ id, status: "duplicate", replacement: null,
        withdrawal: "", reason: "replacement id carries conflicting records" });
      continue;
    }
    const attemptResult = attempt(parseReplacement, groupRows[0]);
    if (!attemptResult.ok) {
      replacements.push({ id: id || "", status: "incomplete", replacement: null, withdrawal: "",
        reason: attemptResult.message });
      continue;
    }
    parsedReplacements.push(attemptResult.value);
  }

  parsedReplacements.sort((a, b) => order(a.id, b.id));
  const confirmed = new Map<string, ReplacementRef>();
  for (const row of parsedReplacements) {
    const target = effective.get(row.withdrawal);
    if (!target) {
      const known = withdrawals.find(item => item.id === row.withdrawal);
      replacements.push({ id: row.id, status: known ? "withdrawal_ineffective" : "unknown_withdrawal",
        replacement: row.raw, withdrawal: row.withdrawal });
      continue;
    }
    if (!row.delivered || row.received > cutoff) {
      replacements.push({ id: row.id, status: "undelivered", replacement: row.raw, withdrawal: row.withdrawal });
      continue;
    }
    if (row.received < target.row.received) {
      replacements.push({ id: row.id, status: "before_withdrawal", replacement: row.raw, withdrawal: row.withdrawal });
      continue;
    }
    if (row.group === target.row.group) {
      replacements.push({ id: row.id, status: "same_group", replacement: row.raw, withdrawal: row.withdrawal,
        reason: "a replacement must be confirmed by another group" });
      continue;
    }
    if ((row.article !== undefined && row.article !== target.row.article) ||
        (row.revision !== undefined && row.revision !== target.row.revision) ||
        (row.passage !== undefined && row.passage !== target.row.passage) ||
        (row.from !== undefined && row.from !== target.row.from) ||
        (row.to !== undefined && row.to !== target.row.to)) {
      replacements.push({ id: row.id, status: "coordinate_mismatch", replacement: row.raw,
        withdrawal: row.withdrawal });
      continue;
    }
    if (row.page === target.row.page && row.panel === target.row.panel && row.medium === target.row.medium) {
      replacements.push({ id: row.id, status: "incomplete", replacement: row.raw, withdrawal: row.withdrawal,
        reason: "replacement repeats the withdrawn panel" });
      continue;
    }
    const ref: ReplacementRef = { id: row.id, page: row.page, panel: row.panel, medium: row.medium,
      at: row.received, editor: row.editor, group: row.group };
    const previous = confirmed.get(row.withdrawal);
    const previousWins = previous !== undefined && (previous.at > ref.at
      || (previous.at === ref.at && order(previous.id, ref.id) > 0));
    if (previousWins) {
      replacements.push({ id: row.id, status: "superseded", replacement: row.raw, withdrawal: row.withdrawal });
      continue;
    }
    if (previous) {
      const obsolete = replacements.find(item => item.id === previous.id);
      if (obsolete) {
        obsolete.status = "superseded";
        obsolete.reason = "a later independent replacement was confirmed";
      }
    }
    confirmed.set(row.withdrawal, ref);
    replacements.push({ id: row.id, status: "confirmed", replacement: row.raw, withdrawal: row.withdrawal });
  }

  const holds: Hold[] = [];
  for (const [id, entry] of effective) {
    const replacement = confirmed.get(id);
    const finding = withdrawals.find(item => item.id === id);
    if (finding) {
      finding.replacement = replacement ?? null;
      if (replacement) finding.status = "replacement_confirmed";
    }
    holds.push({ id, citation: entry.citation, at: entry.row.received,
      editor: entry.row.editor, group: entry.row.group,
      ...(entry.row.page === undefined ? {} : { page: entry.row.page }),
      ...(entry.row.panel === undefined ? {} : { panel: entry.row.panel }),
      ...(entry.row.medium === undefined ? {} : { medium: entry.row.medium }),
      ...(replacement === undefined ? {} : { replacement }) });
  }
  holds.sort((a, b) => order(holdKey(a.citation), holdKey(b.citation)) || a.at - b.at || order(a.id, b.id));
  withdrawals.sort((a, b) => order(a.id, b.id) || order(a.status, b.status));
  replacements.sort((a, b) => order(a.id, b.id) || order(a.status, b.status));
  // Failures are reported in place and never abort the valid records that
  // arrived in the same stream.
  return { schema: "gazette-withdrawal-ledger/1", book: report.book, report: checksum, cutoff,
    withdrawals, replacements, holds };
}

async function passageText(archive: string, manifest: string, article: string, passage: string) {
  const material = await trace(archive, manifest, article);
  const rule = material.entry.passages.find(item => item.id === passage);
  if (!rule) return null;
  const offset = rule.begin - material.entry.edition.begin;
  const stop = rule.end - material.entry.edition.begin;
  const raw = Buffer.from(material.original).subarray(offset, stop);
  let content = "";
  const reader = new Markup(mark => {
    if (mark.kind === "text") content += mark.text;
  });
  reader.push(raw);
  reader.finish();
  return Array.from(content);
}

/** Standalone intake for a gazette-withdrawal/1 document. */
export async function withdrawalDesk(archive: string, input: string, cutoff: number, manifest?: string) {
  const { checksum, report } = await readReport(archive);
  const value = fields(await jsonInput(input), ["schema", "report", "withdrawals", "replacements"], "withdrawals");
  if (value.schema !== "gazette-withdrawal/1" || value.report !== checksum) {
    throw new Error("withdrawals refer to another report");
  }
  const textAt: TextAt | undefined = manifest === undefined ? undefined
    : (article, passage) => passageText(archive, manifest, article, passage);
  return evaluateWithdrawals(report, checksum, value, cutoff, textAt);
}
