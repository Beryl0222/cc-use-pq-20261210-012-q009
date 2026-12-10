import { digest, writeNew } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { exhibition } from "./exhibition.js";
import { jsonInput } from "./inputs.js";
import { withdrawalDesk, type WithdrawalLedger } from "./withdrawal.js";

export interface ExhibitInput {
  report: string;
  proofs: string;
  assets: string;
  plan: string;
  /** Optional gazette-withdrawal/1 intake for this report. */
  withdrawals?: string;
  /** Optional retained ledger supplied by an errata document. */
  ledger?: WithdrawalLedger;
}

async function ledgerFor(input: ExhibitInput, cutoff: number) {
  if (input.ledger) return input.ledger;
  if (input.withdrawals === undefined) return undefined;
  return withdrawalDesk(input.report, input.withdrawals, cutoff);
}

async function collect(input: ExhibitInput, cutoff: number) {
  const ledger = await ledgerFor(input, cutoff);
  return exhibition(input.report, input.proofs, input.assets, input.plan, cutoff, { ledger });
}

type Selection = Awaited<ReturnType<typeof collect>>;
type Stop = Selection["stops"][number];

function mediaId(value: unknown) {
  return identifier(value, "medium");
}

function validateStop(value: unknown): Stop {
  const row = fields(value, ["id", "pages", "required", "approved", "committedBytes", "media",
    "unresolved", "reason"], "route decision");
  const flags = [row.required, row.approved];
  if (flags.some(flag => typeof flag !== "boolean")) throw new Error("invalid route decision flags");
  const pages = rows(row.pages, 500, number => integer(number, "page", 1, 50_000));
  const media = rows(row.media, 4000, mediaId);
  const unresolved = rows(row.unresolved, 20_000, item => {
    const entry = fields(item, ["page", "medium", "reason"], "missing route resource");
    return {
      page: integer(entry.page, "page", 1, 50_000),
      ...(entry.medium === undefined ? {} : { medium: mediaId(entry.medium) }),
      reason: identifier(entry.reason, "resolution"),
    };
  });
  const approved = row.approved as boolean;
  const committedBytes = integer(row.committedBytes, "committed bytes", 0, 512 * 1024 * 1024);
  const reason = identifier(row.reason, "route disposition");
  if (approved ? reason !== "ready" || unresolved.length : committedBytes || reason === "ready") {
    throw new Error("route decision is inconsistent");
  }
  return { id: identifier(row.id, "route"), required: row.required as boolean,
    approved, committedBytes, pages, media, unresolved, reason };
}

function fingerprint(raw: unknown, name: string) {
  if (typeof raw !== "string" || !/^[0-9a-f]{64}$/.test(raw)) {
    throw new Error("invalid " + name + " digest");
  }
  return raw;
}

async function load(path: string) {
  const document = fields(await jsonInput(path, 32 * 1024 * 1024), ["schema", "checksum", "exhibit"], "exhibit archive");
  if (document.schema !== "gazette-exhibit-archive/1" || fingerprint(document.checksum, "exhibit") !== digest(document.exhibit)) {
    throw new Error("invalid exhibit archive");
  }
  const item = fields(document.exhibit, ["book", "programme", "report", "cutoff", "programState",
    "budget", "consumed", "proof", "selection", "assets", "stops", "withdrawals", "replacements"],
    "issued exhibit");
  identifier(item.book, "book");
  identifier(item.programme, "programme");
  fingerprint(item.report, "review");
  fingerprint(item.proof, "proof");
  fingerprint(item.assets, "assets");
  integer(item.cutoff, "cutoff");
  const budget = integer(item.budget, "bundle budget", 0, 512 * 1024 * 1024);
  const used = integer(item.consumed, "consumed", 0, budget);
  const media = rows(item.selection, 4000, mediaId);
  if (new Set(media).size !== media.length) throw new Error("duplicate selected media");
  const stops = rows(item.stops, 800, validateStop);
  if (new Set(stops.map(row => row.id)).size !== stops.length) throw new Error("duplicate route decisions");
  if (stops.reduce((sum, row) => sum + row.committedBytes, 0) !== used) throw new Error("invalid counted bytes");
  const expected = stops.every(row => row.approved || !row.required) ? "ready" : "required_route_pending";
  if (item.programState !== expected) throw new Error("invalid programme state");
  return { checksum: document.checksum as string, selection: item as unknown as Selection };
}

export async function issueExhibit(input: ExhibitInput, cutoff: number, out: string) {
  const exhibit = await collect(input, cutoff);
  const document = { schema: "gazette-exhibit-archive/1", checksum: digest(exhibit), exhibit };
  await writeNew(out, document);
  return document;
}

export async function verifyExhibit(input: ExhibitInput, path: string) {
  const old = await load(path);
  if (digest(await collect(input, old.selection.cutoff)) !== old.checksum) throw new Error("exhibit has changed");
  return { verified: true, checksum: old.checksum, programme: old.selection.programme };
}

function mediaDelta(a: string[], b: string[]) {
  const first = new Set(a);
  const last = new Set(b);
  return {
    released: a.filter(id => !last.has(id)).sort(order),
    added: b.filter(id => !first.has(id)).sort(order),
  };
}

export async function compareExhibits(before: string, after: string) {
  const [a, b] = await Promise.all([load(before), load(after)]);
  const first = a.selection;
  const last = b.selection;
  if (first.book !== last.book || first.programme !== last.programme || first.cutoff > last.cutoff) {
    throw new Error("exhibit archives do not describe one chronological programme");
  }
  const old = new Map(first.stops.map(item => [item.id, item]));
  const next = new Map(last.stops.map(item => [item.id, item]));
  const updates = [...new Set([...old.keys(), ...next.keys()])].sort(order).flatMap(id => {
    const prev = old.get(id) ?? null;
    const current = next.get(id) ?? null;
    if (digest(prev) === digest(current)) return [];
    return { id, before: prev, after: current };
  });
  return {
    programme: first.programme, book: first.book,
    before: { checksum: a.checksum, used: first.consumed, state: first.programState },
    after: { checksum: b.checksum, used: last.consumed, state: last.programState },
    media: mediaDelta(first.selection, last.selection), updates,
  };
}
