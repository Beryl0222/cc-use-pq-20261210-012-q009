const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxText = 64 * 1024;
const maxTag = 4096;

export interface Position {
  begin: number;
  end: number;
}

export type Mark =
  | ({ kind: "text"; text: string } & Position)
  | ({ kind: "open" | "self"; name: string; attributes: Record<string, string> } & Position)
  | ({ kind: "close"; name: string } & Position);

function entities(value: string) {
  const parts = value.split("&");
  let decoded = parts[0];
  for (const part of parts.slice(1)) {
    const end = part.indexOf(";");
    if (end < 0) throw new Error("unclosed entity");
    const code = part.slice(0, end);
    const known = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
    const entity = known.get(code);
    if (entity === undefined) throw new Error("unsupported entity");
    decoded += entity + part.slice(end + 1);
  }
  return decoded;
}

function tag(raw: string, where: Position): Mark {
  const close = /^\/([a-z][a-z0-9-]*)\s*$/.exec(raw);
  if (close) return { kind: "close", name: close[1], ...where };
  const name = /^[a-z][a-z0-9-]*/.exec(raw)?.[0];
  if (!name) throw new Error("expected local markup tag");
  const match = /\s+([a-z][a-z0-9-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const attributes: Record<string, string> = Object.create(null);
  let cursor = name.length;
  while (cursor < raw.length) {
    const next = raw.slice(cursor).trim();
    if (!next || next === "/") {
      return { kind: next ? "self" : "open", name, attributes, ...where };
    }
    match.lastIndex = cursor;
    const attribute = match.exec(raw);
    if (!attribute || Object.hasOwn(attributes, attribute[1])) throw new Error("invalid or duplicate attribute");
    attributes[attribute[1]] = entities(attribute[2] ?? attribute[3]);
    cursor = match.lastIndex;
  }
  return { kind: "open", name, attributes, ...where };
}

export class Markup {
  private readonly buffer = Buffer.allocUnsafe(maxText);
  private offset = 0;
  private begin = 0;
  private used = 0;
  private quote = 0;
  private inTag = false;
  private terminal = false;

  constructor(private readonly emit: (mark: Mark) => void) {}

  private append(byte: number) {
    if (this.used >= (this.inTag ? maxTag : maxText)) throw new Error("markup token too large");
    this.buffer[this.used++] = byte;
  }

  private flushText(end: number) {
    if (!this.used) return;
    const text = entities(decode.decode(this.buffer.subarray(0, this.used)));
    this.emit({ kind: "text", text, begin: this.begin, end });
    this.used = 0;
  }

  push(bytes: Uint8Array) {
    if (this.terminal) throw new Error("markup reader is closed");
    for (const byte of bytes) {
      const at = this.offset++;
      if (!this.inTag) {
        if (byte === 60) {
          this.flushText(at);
          this.inTag = true;
          this.begin = at;
        } else this.append(byte);
      } else if (this.quote) {
        this.append(byte);
        if (byte === this.quote) this.quote = 0;
      } else if (byte === 34 || byte === 39) {
        this.quote = byte;
        this.append(byte);
      } else if (byte === 62) {
        const raw = decode.decode(this.buffer.subarray(0, this.used));
        this.emit(tag(raw, { begin: this.begin, end: this.offset }));
        this.inTag = false;
        this.used = 0;
        this.begin = this.offset;
      } else {
        if (byte === 60) throw new Error("nested tag opening");
        this.append(byte);
      }
    }
  }

  finish() {
    if (this.terminal) return;
    this.terminal = true;
    if (this.inTag) throw new Error("markup ended before tag close");
    this.flushText(this.offset);
  }
}
