import { Markup, type Mark, type Position } from "./markup.js";

export interface Passage extends Position {
  readonly id: string;
  readonly language: string;
  readonly text: string;
}
export interface Citation extends Position {
  readonly passage: string;
  readonly from: number;
  readonly to: number;
  readonly medium: string;
  readonly start: number;
  readonly stop: number;
  readonly alternate?: string;
}

export interface Edition extends Position {
  readonly article: string;
  readonly revision: number;
  readonly received: number;
  readonly publisher: string;
  readonly previous?: string;
  readonly passages: Passage[];
  readonly citations: Citation[];
}

export function key(value: string | undefined, field: string) {
  if (!value || !/^[A-Za-z][A-Za-z0-9_-]{0,59}$/.test(value)) throw new Error("invalid " + field);
  return value;
}

export function minute(value: string | undefined, field: string) {
  if (!value || !/^(0|[1-9][0-9]{0,8})$/.test(value)) throw new Error("invalid " + field);
  return Number(value);
}

function attributes(mark: Extract<Mark, { attributes: unknown }>, allowed: string[]) {
  for (const field of Object.keys(mark.attributes)) {
    if (!allowed.includes(field)) throw new Error("unknown " + mark.name + " attribute " + field);
  }
  return mark.attributes;
}

function openEdition(mark: Extract<Mark, { attributes: unknown }>): Edition {
  const a = attributes(mark, ["id", "revision", "received", "publisher", "previous"]);
  const revision = minute(a.revision, "revision");
  if (revision < 1 || (revision === 1) !== (a.previous === undefined)) {
    throw new Error("revision needs the immediately preceding source digest");
  }
  if (a.previous !== undefined && !/^[a-f0-9]{64}$/.test(a.previous)) {
    throw new Error("invalid previous digest");
  }
  return {
    article: key(a.id, "article"), revision, received: minute(a.received, "receipt"),
    publisher: key(a.publisher, "publisher"), begin: mark.begin, end: mark.end,
    passages: [], citations: [], ...(a.previous === undefined ? {} : { previous: a.previous }),
  };
}

function openPassage(mark: Extract<Mark, { attributes: unknown }>): Passage {
  const a = attributes(mark, ["id", "lang"]);
  return { id: key(a.id, "passage"), language: key(a.lang, "language"), text: "",
    begin: mark.begin, end: mark.end };
}

function readCitation(mark: Extract<Mark, { attributes: unknown }>): Citation {
  const a = attributes(mark, ["passage", "from", "to", "media", "start", "stop", "alternate"]);
  const from = minute(a.from, "text lower bound");
  const to = minute(a.to, "text upper bound");
  const start = minute(a.start, "media start");
  const stop = minute(a.stop, "media stop");
  if (from >= to || start >= stop) throw new Error("empty citation window");
  return { passage: key(a.passage, "passage"), from, to, medium: key(a.media, "media"),
    start, stop, begin: mark.begin, end: mark.end,
    ...(a.alternate === undefined ? {} : { alternate: key(a.alternate, "alternate media") }) };
}

export class EditionReader {
  private readonly tokens = new Markup(mark => this.process(mark));
  private current?: Edition;
  private passage?: Passage;
  private seen = new Set<string>();

  constructor(private readonly emit: (edition: Edition) => void) {}

  private process(mark: Mark) {
    if (mark.kind === "text") {
      if (this.passage) {
        this.passage = { ...this.passage, text: this.passage.text + mark.text };
      } else if (mark.text.trim()) throw new Error("text outside a passage");
      return;
    }
    if (mark.kind === "close") {
      if (mark.name === "passage" && this.current && this.passage) {
        if (!this.passage.text.trim()) throw new Error("empty passage");
        this.current.passages.push({ ...this.passage, end: mark.end });
        this.passage = undefined;
      } else if (mark.name === "article" && this.current && !this.passage) {
        if (!this.current.passages.length) throw new Error("article must contain at least one passage");
        this.emit({ ...this.current, end: mark.end });
        this.current = undefined;
        this.seen.clear();
      } else throw new Error("unexpected closing tag " + mark.name);
      return;
    }
    if (mark.name === "article" && mark.kind === "open" && !this.current) {
      this.current = openEdition(mark);
    } else if (mark.name === "passage" && mark.kind === "open" && this.current && !this.passage) {
      if (this.current.passages.length >= 256) throw new Error("too many passages");
      this.passage = openPassage(mark);
      if (this.seen.has(this.passage.id)) throw new Error("duplicate passage");
      this.seen.add(this.passage.id);
    } else if (mark.name === "cite" && mark.kind === "self" && this.current && !this.passage) {
      if (this.current.citations.length >= 2048) throw new Error("too many citations");
      this.current.citations.push(readCitation(mark));
    } else throw new Error("unexpected tag " + mark.name);
  }

  push(chunk: Uint8Array) {
    this.tokens.push(chunk);
  }

  finish() {
    this.tokens.finish();
    if (this.current) throw new Error("article was not closed");
  }
}
