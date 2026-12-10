import { digest, readReport } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { splitReport } from "./copydesk.js";
import { jsonInput } from "./inputs.js";
import { holdKey, withdrawalDesk, type WithdrawalLedger } from "./withdrawal.js";

type Placement = ReturnType<typeof splitReport>["placements"][number];
export interface Proof {
  article: string;
  revision: number;
  passage: string;
  from: number;
  to: number;
  page: number;
  panel: string;
  medium: string;
  checkedAt: number;
  /** Set on a synthetic panel supplied by a confirmed replacement page. */
  replacement?: string;
}

function readProof(raw: unknown): Proof {
  const fieldsOfProof = ["article", "revision", "passage", "from", "to", "page", "panel", "medium", "checkedAt"];
  const item = fields(raw, fieldsOfProof, "page proof");
  const from = integer(item.from, "start");
  return {
    article: identifier(item.article, "article"), revision: integer(item.revision, "edition", 1),
    passage: identifier(item.passage, "passage"), from, to: integer(item.to, "end", from + 1),
    page: integer(item.page, "page", 1, 50_000), panel: identifier(item.panel, "panel"),
    medium: identifier(item.medium, "confirmed medium"), checkedAt: integer(item.checkedAt, "proof minute"),
  };
}

function citationId(where: Pick<Proof, "article" | "passage" | "from" | "to">) {
  return [where.article, where.passage, where.from, where.to].join("/");
}

function panelId(where: Proof) {
  return where.page + "/" + where.panel;
}

function orderProofs(a: Proof, b: Proof) {
  return a.page - b.page || order(a.panel, b.panel) || order(citationId(a), citationId(b))
    || a.checkedAt - b.checkedAt || a.revision - b.revision || order(a.medium, b.medium);
}

async function packet(path: string) {
  const item = fields(await jsonInput(path), ["schema", "book", "report", "proofs"], "page packet");
  if (item.schema !== "gazette-pages/1" || typeof item.report !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.report)) throw new Error("invalid page packet");
  const proofs = rows(item.proofs, 20_000, readProof).sort(orderProofs);
  return { book: identifier(item.book, "book"), report: item.report, proofs };
}

type Assessment = "verified" | "unknown_citation" | "before_signoff" | "out_of_date" |
  "wrong_medium" | "competing_positions" | "panel_reused" | "withdrawn" | "printed_retained";
interface Outcome {
  code: Assessment;
  proof: Proof;
}

function same(a: Proof, b: Proof) {
  return a.revision === b.revision && a.medium === b.medium &&
    a.page === b.page && a.panel === b.panel;
}

function initial(proof: Proof, target: Placement | undefined, issued: number): Assessment {
  if (!target) return "unknown_citation";
  if (proof.checkedAt < issued) return "before_signoff";
  if (target.revision !== proof.revision) return "out_of_date";
  if (target.medium !== proof.medium) return "wrong_medium";
  return "verified";
}

function grouped<T>(input: T[], key: (row: T) => string) {
  const all = new Map<string, T[]>();
  for (const item of input) {
    const id = key(item);
    const list = all.get(id) ?? [];
    list.push(item);
    all.set(id, list);
  }
  return all;
}

function assign(candidates: Outcome[]) {
  const valid = candidates.filter(row => row.code === "verified");
  const byCitation = grouped(valid, row => citationId(row.proof));
  const byPanel = grouped(valid, row => panelId(row.proof));
  const repeat = new Set<Outcome>();
  for (const [key, findings] of byCitation) {
    const [first, ...rest] = findings;
    if (rest.some(row => !same(first.proof, row.proof))) {
      for (const row of findings) row.code = "competing_positions";
      continue;
    }
    const shared = byPanel.get(panelId(first.proof))!;
    if (shared.some(row => citationId(row.proof) !== key)) {
      for (const row of findings) row.code = "panel_reused";
      continue;
    }
    for (const row of rest) repeat.add(row);
  }
  return candidates.filter(row => !repeat.has(row));
}

export interface PageOptions {
  archive?: string;
  manifest?: string;
  /** The same withdrawal intake that accompanied these proofs, if any. */
  intake?: string;
  /** Rows already evaluated by the caller (for example from gazette-errata). */
  ledger?: WithdrawalLedger;
}

export async function checkPages(archive: string, input: string, at: number, options: PageOptions = {}) {
  const [issued, proof] = await Promise.all([readReport(archive), packet(input)]);
  integer(at, "proof cutoff", issued.report.cutoff);
  if (proof.report !== issued.checksum || proof.book !== issued.report.book) throw new Error("proofs refer to a different edition report");
  const ledger = options.ledger ?? (options.intake === undefined ? undefined
    : await withdrawalDesk(archive, options.intake, at, options.manifest));
  const desk = splitReport(issued.report);
  const retained = new Map((ledger?.holds ?? []).map(row => [holdKey(row.citation), row]));
  const expected = new Map(desk.placements.map(row => [citationId(row), row]));
  const visible = proof.proofs.filter(row => row.checkedAt <= at);
  const audit = assign(visible.map(row => ({ code: initial(row, expected.get(citationId(row)), issued.report.cutoff), proof: row })));
  // A printed physical plate keeps the credential it had when it was printed:
  // its audit stays verified, even when a later withdrawal releases the plate
  // from being scheduled onward.  Only an unprinted (or as yet unverified)
  // plate is released, and the retraction is reported separately so callers
  // can tell the two apart without consulting the current publication alone.
  const retainedProofs: Proof[] = [];
  const withdrawn = new Set<string>();
  for (const row of audit) {
    const hold = retained.get(citationId(row.proof));
    if (!hold) continue;
    retainedProofs.push(row.proof);
    if (row.code === "verified") row.code = "printed_retained";
    else withdrawn.add(citationId(row.proof));
  }
  const confirmed = new Set(audit.filter(row => row.code === "verified").map(row => citationId(row.proof)));
  // A retracted placement is no longer owed a panel: it is held for
  // withdrawal handling, not listed as missing publication work.
  const missing = desk.placements.filter(row => !confirmed.has(citationId(row)) && !retained.has(citationId(row)));
  const pages = grouped(audit.filter(row => row.code === "verified"), row => String(row.proof.page));
  return {
    book: proof.book, report: issued.checksum, proofChecksum: digest(proof), cutoff: at,
    audit, missing, editingPending: desk.queue,
    ...(ledger === undefined ? {} : { withdrawals: ledger }),
    retained: retainedProofs.sort(orderProofs).map(row => citationId(row)),
    released: [...withdrawn].sort(order),
    pages: [...pages.values()].map(rows => ({
      page: rows[0].proof.page, panels: rows.map(row => row.proof),
    })),
  };
}
