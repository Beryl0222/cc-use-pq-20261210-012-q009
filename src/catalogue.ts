import { key } from "./edition.js";

export interface Window {
  start: number;
  stop: number;
}

export interface Medium {
  id: string;
  languages: string[];
  duration: number;
  available: Window[];
  received: number;
  withdrawn?: number;
}

export interface Rules {
  book: string;
  ownership: { article: string; publisher: string }[];
  media: Medium[];
}

export function fields(value: unknown, allowed: string[], context: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid " + context);
  const row = value as Record<string, unknown>;
  for (const k of Object.keys(row)) {
    if (!allowed.includes(k)) throw new Error("unknown " + context + " field " + k);
  }
  return row;
}

export function identifier(value: unknown, field: string) {
  if (typeof value !== "string") throw new Error("missing " + field);
  return key(value, field);
}

export function integer(value: unknown, field: string, min = 0, max = 999_999_999): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("invalid " + field);
  }
  return value;
}

export function rows<T>(value: unknown, limit: number, read: (x: unknown) => T) {
  if (!Array.isArray(value) || value.length > limit) throw new Error("invalid collection");
  return value.map(record => read(record));
}

export function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byId<T>(items: T[], id: (row: T) => string) {
  if (new Set(items.map(id)).size !== items.length) throw new Error("duplicate catalogue identity");
  return items.sort((a, b) => order(id(a), id(b)));
}

export function windows(values: Window[]) {
  const sorted = values.slice().sort((a, b) => a.start - b.start || a.stop - b.stop);
  const combined: Window[] = [];
  for (const window of sorted) {
    const previous = combined.at(-1);
    if (!previous || previous.stop < window.start) combined.push({ ...window });
    else previous.stop = Math.max(previous.stop, window.stop);
  }
  return combined;
}

function medium(value: unknown): Medium {
  const row = fields(value, ["id", "languages", "duration", "available", "received", "withdrawn"], "medium");
  const duration = integer(row.duration, "duration", 1);
  const received = integer(row.received, "medium receipt");
  const languages = byId(rows(row.languages, 40, x => identifier(x, "language")), x => x);
  if (!languages.length) throw new Error("medium needs a language");
  const raw = rows(row.available, 2000, item => {
    const range = fields(item, ["start", "stop"], "media window");
    const start = integer(range.start, "media window start", 0, duration - 1);
    return { start, stop: integer(range.stop, "media window end", start + 1, duration) };
  });
  return { id: identifier(row.id, "media id"), languages, duration, available: windows(raw), received,
    ...(row.withdrawn === undefined ? {} : { withdrawn: integer(row.withdrawn, "withdrawal", received) }) };
}

export function readRules(value: unknown): Rules {
  const rule = fields(value, ["book", "ownership", "media"], "catalogue");
  const ownership = byId(rows(rule.ownership, 800, item => {
    const row = fields(item, ["article", "publisher"], "ownership");
    return { article: identifier(row.article, "article"), publisher: identifier(row.publisher, "publisher") };
  }), item => item.article);
  return { book: identifier(rule.book, "book"), ownership,
    media: byId(rows(rule.media, 4000, medium), item => item.id) };
}

export function coverage(available: readonly Window[], wanted: Window) {
  const gaps: Window[] = [];
  let cursor = wanted.start;
  for (const range of available) {
    if (range.stop <= cursor || range.start >= wanted.stop) continue;
    if (cursor < range.start) gaps.push({ start: cursor, stop: range.start });
    cursor = Math.max(cursor, Math.min(range.stop, wanted.stop));
    if (cursor === wanted.stop) break;
  }
  if (cursor < wanted.stop) gaps.push({ start: cursor, stop: wanted.stop });
  return gaps;
}
