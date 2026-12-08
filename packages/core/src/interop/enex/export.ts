// ENEX export (docs/IMPORT-EXPORT.md 8). A pure emitter: every piece of note text, attribute value and
// title is XML-escaped, so text from a note never becomes markup. Note links, labels and date marks
// are written as plain text and counted.
import { matchAttachment } from "../../attachments/names";
import { findDatedLines } from "../../content/dates";
import { instantOf } from "../../content/day";
import { findLabelMatches, labelCandidates } from "../../content/labels";
import { markdownBody } from "../../content/markdown-body";
import { scanBody, type ScannedLine } from "../../content/scan";
import { displayTitle } from "../../content/title";
import { isCodeNote, noteTopics } from "../../format/accessors";
import { parseNote } from "../../format/parse";
import { findLinks } from "../../links/find";
import { importDate, encodeUtf8 } from "../common";
import type { ExportContext, ExportNote, ExportResult, LossKind } from "../types";
import { encodeBase64, md5Hex } from "./bytes";
import { MIME_EXTENSIONS } from "./import";

/** Known keys that have no place in ENEX (`metadata-dropped` each). */
const DROPPED_KEYS = [
  "color",
  "shape",
  "pinned",
  "archived",
  "labels",
  "start",
  "code",
  "ai-chat",
] as const;

/** Known keys an invalid value of which is not counted (they have a fallback or are structural). */
const FALLBACK_KEYS: ReadonlySet<string> = new Set([
  "id",
  "created",
  "updated",
  "postapad",
  "title",
]);

/**
 * XML text: `&`, `<`, `>`, `"` escaped; characters XML 1.0 cannot hold (C0 controls other than tab,
 * LF and CR, U+FFFE, U+FFFF) become U+FFFD.
 */
export function escapeXml(s: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is replaced
  return s.replace(/[&<>"]|[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "�";
    }
  });
}

/** `YYYYMMDDTHHMMSSZ` of epoch ms. */
export function enexTime(ms: number): string {
  const d = new Date(Math.floor(ms / 1000) * 1000);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return (
    `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

/** MIME type of an attachment name by its extension (the import table read backwards). */
export function mimeForName(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
  if (ext === "jpeg") return "image/jpeg";
  for (const [mime, e] of MIME_EXTENSIONS) if (e === ext) return mime;
  return "application/octet-stream";
}

const isAsciiPunct = (c: string | undefined): boolean =>
  c !== undefined && /[!-/:-@[-`{-~]/.test(c);

/** A replaced range of the body, rendered by `render`. */
interface Special {
  readonly from: number;
  readonly to: number;
  readonly render: () => string;
}

interface Embedded {
  readonly name: string;
  readonly hash: string;
  readonly mime: string;
}

/** Converts one note body to the inside of `<en-note>`. */
class Emitter {
  private readonly specials = new Map<number, Special>();
  readonly embedded = new Map<string, Embedded>();

  constructor(
    private readonly body: string,
    private readonly attachments: ExportNote["attachments"],
    private readonly titleOf: (id: string) => string | null,
    private readonly lossy: Partial<Record<LossKind, number>>,
  ) {}

  private count(kind: LossKind, n = 1): void {
    if (n > 0) this.lossy[kind] = (this.lossy[kind] ?? 0) + n;
  }

  /** Finds links, embeds and labels; counts what is written as text. */
  prepare(): void {
    const body = this.body;
    const list: Special[] = [];
    const scan = findLinks(body);
    for (const l of scan.notes) {
      const text =
        l.text ??
        (l.target.kind === "id" ? this.titleOf(l.target.id) : l.target.title) ??
        body.slice(l.from, l.to);
      list.push({ from: l.from, to: l.to, render: () => escapeXml(text) });
      this.count("note-links-as-text");
    }
    for (const e of scan.noteEmbeds) {
      const text = e.text ?? this.titleOf(e.id) ?? body.slice(e.from, e.to);
      list.push({ from: e.from, to: e.to, render: () => escapeXml(text) });
      this.count("note-links-as-text");
    }
    const names = this.attachments.map((a) => a.name);
    for (const e of scan.embeds) {
      const name = matchAttachment(e.name, names);
      const att = name === null ? undefined : this.attachments.find((a) => a.name === name);
      if (att === undefined) {
        list.push({ from: e.from, to: e.to, render: () => escapeXml(body.slice(e.from, e.to)) });
        continue;
      }
      list.push({ from: e.from, to: e.to, render: () => this.media(att) });
    }
    for (const u of scan.urls) {
      if (u.kind === "inline" && !u.image && u.openable) {
        const close = this.closingBracket(u.from + 1, u.to);
        list.push({
          from: u.from,
          to: u.to,
          render: () => `<a href="${escapeXml(u.url)}">${this.inline(u.from + 1, close)}</a>`,
        });
      } else if (u.kind === "inline" && !u.image) {
        const close = this.closingBracket(u.from + 1, u.to);
        list.push({ from: u.from, to: u.to, render: () => this.inline(u.from + 1, close) });
      } else {
        list.push({ from: u.from, to: u.to, render: () => escapeXml(body.slice(u.from, u.to)) });
      }
    }
    for (const m of findLabelMatches(body, labelCandidates(body))) {
      const from = m.wrap ? m.wrap.from : m.from;
      const to = m.wrap ? m.wrap.to : m.to;
      list.push({ from, to, render: () => escapeXml(body.slice(from, to)) });
      this.count("labels-as-text");
    }
    for (const d of findDatedLines(body))
      this.count("dates-as-text", (d.start ? 1 : 0) + (d.due ? 1 : 0));
    list.sort((a, b) => a.from - b.from || b.to - a.to);
    let end = -1;
    for (const s of list) {
      if (s.from < end) continue;
      this.specials.set(s.from, s);
      end = s.to;
    }
  }

  private media(att: ExportNote["attachments"][number]): string {
    let e = this.embedded.get(att.name);
    if (e === undefined) {
      e = { name: att.name, hash: md5Hex(att.bytes), mime: mimeForName(att.name) };
      this.embedded.set(att.name, e);
    }
    return `<en-media hash="${e.hash}" type="${escapeXml(e.mime)}"/>`;
  }

  /** Index of the `]` that closes link text starting at `from` (bounded by `to`). */
  private closingBracket(from: number, to: number): number {
    let depth = 0;
    for (let i = from; i < to; i++) {
      const c = this.body[i];
      if (c === "\\") i++;
      else if (c === "[") depth++;
      else if (c === "]") {
        if (depth === 0) return i;
        depth--;
      }
    }
    return from;
  }

  /** Index of a backtick run of exactly `len` at or after `from` before `to`, or -1. */
  private codeClose(from: number, to: number, len: number): number {
    const s = this.body;
    for (let j = s.indexOf("`", from); j !== -1 && j < to; j = s.indexOf("`", j)) {
      let e = j;
      while (e < to && s[e] === "`") e++;
      if (e - j === len) return j;
      j = e;
    }
    return -1;
  }

  /** Inline ENML of `body[a, b)`: emphasis, code, links; everything else escaped text. */
  inline(a: number, b: number): string {
    const s = this.body;
    const failed = new Map<string, number>();
    let out = "";
    let i = a;
    while (i < b) {
      const sp = this.specials.get(i);
      if (sp !== undefined && sp.to <= b) {
        out += sp.render();
        i = sp.to;
        continue;
      }
      const c = s[i]!;
      if (c === "\\" && isAsciiPunct(s[i + 1]) && i + 1 < b) {
        out += escapeXml(s[i + 1]!);
        i += 2;
        continue;
      }
      if (c === "`") {
        let e = i;
        while (e < b && s[e] === "`") e++;
        const len = e - i;
        const close = this.codeClose(e, b, len);
        if (close === -1) {
          out += escapeXml(s.slice(i, e));
          i = e;
          continue;
        }
        let code = s.slice(e, close).replace(/\n/g, " ");
        if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") {
          code = code.slice(1, -1);
        }
        out += `<code>${escapeXml(code)}</code>`;
        i = close + len;
        continue;
      }
      if (c === "*" || c === "_" || c === "~") {
        let e = i;
        while (e < b && s[e] === c) e++;
        const len = e - i;
        const tries: [string, string][] =
          c === "~"
            ? len === 2
              ? [["~~", "s"]]
              : []
            : len >= 2
              ? [
                  [c + c, "b"],
                  [c, "i"],
                ]
              : [[c, "i"]];
        let done = false;
        for (const [marker, tag] of tries) {
          const close = this.emphasisClose(i, marker, b, failed);
          if (close === -1) continue;
          out += `<${tag}>${this.inline(i + marker.length, close)}</${tag}>`;
          i = close + marker.length;
          done = true;
          break;
        }
        if (done) continue;
        out += escapeXml(s.slice(i, e));
        i = e;
        continue;
      }
      out += escapeXml(c);
      i++;
    }
    return out;
  }

  /** Closing delimiter of emphasis opened at `open` with `marker`, before `b`; -1 when none. */
  private emphasisClose(
    open: number,
    marker: string,
    b: number,
    failed: Map<string, number>,
  ): number {
    const s = this.body;
    const ch = marker[0]!;
    const start = open + marker.length;
    const next = s[start];
    if (next === undefined || start >= b || /\s/.test(next)) return -1;
    if (ch === "_" && /[\p{L}\p{N}]/u.test(s[open - 1] ?? "")) return -1;
    const known = failed.get(marker);
    if (known !== undefined && known <= start) return -1;
    for (let j = start + 1; j < b; j++) {
      const sp = this.specials.get(j);
      if (sp !== undefined) {
        j = sp.to - 1;
        continue;
      }
      const c = s[j];
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "`") {
        let e = j;
        while (e < b && s[e] === "`") e++;
        const close = this.codeClose(e, b, e - j);
        j = close === -1 ? e - 1 : close + (e - j) - 1;
        continue;
      }
      if (c !== ch || !s.startsWith(marker, j)) continue;
      let e = j;
      while (e < b && s[e] === ch) e++;
      const run = e - j;
      if (run !== marker.length && !(ch !== "~" && run > marker.length && marker.length === 2)) {
        j = e - 1;
        continue;
      }
      if (/\s/.test(s[j - 1] ?? " ")) {
        j = e - 1;
        continue;
      }
      if (ch === "_" && /[\p{L}\p{N}]/u.test(s[j + marker.length] ?? "")) {
        j = e - 1;
        continue;
      }
      return j;
    }
    failed.set(marker, Math.min(known ?? start, start));
    return -1;
  }

  /** Inline ENML of a line's content `[a, b)` with spaces and tabs trimmed at both ends. */
  private lineContent(a: number, b: number): string {
    const s = this.body;
    while (a < b && (s[a] === " " || s[a] === "\t")) a++;
    while (b > a && (s[b - 1] === " " || s[b - 1] === "\t")) b--;
    return this.inline(a, b);
  }

  /** The `<en-note>` content of the body. */
  blocks(): string {
    const lines = scanBody(this.body);
    const out: string[] = [];
    let started = false;
    let blank = false;
    const lists: { indent: number; content: number; tag: "ul" | "ol" }[] = [];
    const closeLists = (): void => {
      while (lists.length > 0) out.push(`</li></${lists.pop()!.tag}>`);
    };
    const emit = (html: string): void => {
      if (blank && started) out.push("<div><br/></div>");
      blank = false;
      started = true;
      out.push(html);
    };
    const end = (l: ScannedLine): number => l.start + l.text.length;

    for (let k = 0; k < lines.length; k++) {
      const l = lines[k]!;
      if (l.kind === "blank") {
        closeLists();
        blank = true;
        continue;
      }
      // Fenced code.
      const fence = /^( {0,3})(`{3,}|~{3,})/.exec(l.text);
      if (l.kind === "fence" && fence) {
        closeLists();
        const marker = fence[2]!;
        const indent = fence[1]!.length;
        const code: string[] = [];
        let j = k + 1;
        for (; j < lines.length; j++) {
          const m = lines[j]!;
          if (m.kind !== "fence") break;
          const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(m.text);
          if (
            closing &&
            closing[1]!.startsWith(marker[0]!) &&
            closing[1]!.length >= marker.length
          ) {
            j++;
            break;
          }
          code.push(m.text.replace(new RegExp(`^ {0,${String(indent)}}`), ""));
        }
        k = j - 1;
        emit(`<pre>${escapeXml(code.join("\n"))}</pre>`);
        continue;
      }
      if (l.kind === "indented-code") {
        closeLists();
        const code: string[] = [];
        let j = k;
        while (j < lines.length && lines[j]!.kind === "indented-code") {
          code.push(lines[j]!.text.replace(/^(?: {4}|\t| {0,3}\t)/, ""));
          j++;
        }
        k = j - 1;
        emit(`<pre>${escapeXml(code.join("\n"))}</pre>`);
        continue;
      }
      // Block quote: a `<div>` per line.
      if (/^ {0,3}>/.test(l.text) && l.kind !== "fence") {
        closeLists();
        const parts: string[] = [];
        let j = k;
        while (j < lines.length && lines[j]!.kind !== "blank" && /^ {0,3}>/.test(lines[j]!.text)) {
          const m = lines[j]!;
          const prefix = /^(?: {0,3}>[ \t]?)+/.exec(m.text)![0].length;
          const html = this.lineContent(m.start + prefix, end(m));
          parts.push(html === "" ? "<div><br/></div>" : `<div>${html}</div>`);
          j++;
        }
        k = j - 1;
        emit(`<blockquote>${parts.join("")}</blockquote>`);
        continue;
      }
      if (l.kind === "heading") {
        const m = /^ {0,3}(#{1,6})(?:[ \t]+|$)/.exec(l.text);
        if (m) {
          closeLists();
          let to = l.text.length;
          const closing = /(?:^|[ \t]+)#+[ \t]*$/.exec(l.text.slice(m[0].length));
          if (closing) to = m[0].length + closing.index;
          const level = String(m[1]!.length);
          emit(`<h${level}>${this.lineContent(l.start + m[0].length, l.start + to)}</h${level}>`);
          continue;
        }
      }
      if (l.kind === "thematic-break") {
        closeLists();
        emit("<hr/>");
        continue;
      }
      if (l.kind === "table") {
        closeLists();
        const rows: string[] = [];
        let j = k;
        while (j < lines.length && lines[j]!.kind === "table") {
          const m = lines[j]!;
          if (!/^[ \t|:-]+$/.test(m.text) || !m.text.includes("-")) {
            const cells = this.cells(m.text).map(
              ([a, b]) => `<td>${this.lineContent(m.start + a, m.start + b)}</td>`,
            );
            rows.push(`<tr>${cells.join("")}</tr>`);
          }
          j++;
        }
        k = j - 1;
        emit(`<table>${rows.join("")}</table>`);
        continue;
      }
      if (l.kind === "html") {
        closeLists();
        emit(`<div>${escapeXml(l.text)}</div>`);
        continue;
      }
      // List items.
      const item = l.listItem ? /^( *)([-+*]|\d{1,9}[.)])([ \t]*)/.exec(l.text) : null;
      if (item) {
        const indent = item[1]!.length;
        const tag = /\d/.test(item[2]![0]!) ? "ol" : "ul";
        const gap = item[3]!.length;
        const content = indent + item[2]!.length + (gap === 0 || gap > 4 ? 1 : gap);
        const task = l.taskFrom >= 0;
        const checked = task && /[xX]/.test(l.text[l.taskFrom + 1] ?? "");
        const html = this.lineContent(l.start + l.inlineFrom, end(l));
        const todo = task ? `<en-todo checked="${checked ? "true" : "false"}"/>` : "";
        while (lists.length > 0 && indent < lists[lists.length - 1]!.indent) {
          out.push(`</li></${lists.pop()!.tag}>`);
        }
        const top = lists[lists.length - 1];
        if (task && (top === undefined || indent < lists[0]!.content)) {
          closeLists();
          emit(`<div>${todo}${html}</div>`);
          continue;
        }
        if (top !== undefined && indent >= top.content) {
          out.push(`<${tag}><li>${todo}${html}`);
          lists.push({ indent, content, tag });
        } else if (top !== undefined) {
          if (top.tag === tag) out.push(`</li><li>${todo}${html}`);
          else {
            out.push(`</li></${top.tag}><${tag}><li>${todo}${html}`);
            lists[lists.length - 1] = { indent, content, tag };
          }
        } else {
          emit(`<${tag}><li>${todo}${html}`);
          lists.push({ indent, content, tag });
        }
        continue;
      }
      const html = this.lineContent(l.start, end(l));
      if (lists.length > 0) {
        // A continuation line of the open list item.
        out.push(`<br/>${html}`);
        continue;
      }
      emit(html === "" ? "<div><br/></div>" : `<div>${html}</div>`);
    }
    closeLists();
    return out.join("");
  }

  /** Cell ranges `[from, to)` of a table row (relative to the line), outer pipes removed. */
  private cells(text: string): [number, number][] {
    const out: [number, number][] = [];
    let i = 0;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (text[i] === "|") i++;
    let from = i;
    let inCode = 0;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === "`") {
        let e = i;
        while (text[e] === "`") e++;
        const len = e - i;
        if (inCode === 0) inCode = len;
        else if (inCode === len) inCode = 0;
        i = e - 1;
        continue;
      }
      if (c === "|" && inCode === 0) {
        out.push([from, i]);
        from = i + 1;
      }
    }
    if (text.slice(from).trim() !== "") out.push([from, text.length]);
    return out;
  }
}

/** Exports notes to one `.enex` file (docs/IMPORT-EXPORT.md 8). */
export function exportEnex(notes: readonly ExportNote[], ctx: ExportContext): ExportResult {
  const lossy: Partial<Record<LossKind, number>> = {};
  const parsed = notes.map((n) => ({ note: n, parsed: parseNote(n.text) }));
  const titles = new Map<string, string>();
  for (const p of parsed) titles.set(p.note.id.toUpperCase(), displayTitle(p.parsed));
  const titleOf = (id: string): string | null => titles.get(id.toUpperCase()) ?? null;

  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">\n',
    `<en-export export-date="${enexTime(ctx.now)}" application="Postapad" version="1">\n`,
  ];
  for (const { note, parsed: p } of parsed) {
    const known = p.metadata.known;
    const bump = (kind: LossKind): void => {
      lossy[kind] = (lossy[kind] ?? 0) + 1;
    };
    for (const k of DROPPED_KEYS) if (known[k] !== undefined) bump("metadata-dropped");
    if (p.metadata.unknownKeys.length > 0) {
      lossy["metadata-dropped"] = (lossy["metadata-dropped"] ?? 0) + p.metadata.unknownKeys.length;
    }
    for (const k of p.metadata.invalidKeys) if (!FALLBACK_KEYS.has(k)) bump("metadata-dropped");

    let inner: string;
    let embedded: Embedded[] = [];
    if (isCodeNote(known)) {
      const body = p.source.body.replace(/\n$/, "");
      inner = body === "" ? "" : `<pre>${escapeXml(body)}</pre>`;
    } else {
      const em = new Emitter(markdownBody(p), note.attachments, titleOf, lossy);
      em.prepare();
      inner = em.blocks();
      embedded = note.attachments
        .map((a) => em.embedded.get(a.name))
        .filter((e): e is Embedded => e !== undefined);
    }
    const enml =
      '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n' +
      '<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">\n' +
      `<en-note>${inner}</en-note>`;
    const cdata = enml.replace(/\]\]>/g, "]]]]><![CDATA[>");

    const time = (v: string | undefined): string => {
      const ms = v === undefined ? null : instantOf(v);
      return enexTime(ms ?? ctx.now);
    };
    let reminder = "";
    if (known.due !== undefined) {
      const due = known.due;
      const ms =
        due.length === 10
          ? Date.UTC(
              Number(due.slice(0, 4)),
              Number(due.slice(5, 7)) - 1,
              Number(due.slice(8, 10)),
            ) -
            ctx.offsetMinutes * 60000
          : instantOf(due);
      if (ms !== null && Number.isFinite(ms))
        reminder = `<reminder-time>${enexTime(ms)}</reminder-time>`;
    }
    const tags = noteTopics(known)
      .map((t) => `<tag>${escapeXml(t)}</tag>`)
      .join("");
    const resources = embedded
      .map((e) => {
        const att = note.attachments.find((a) => a.name === e.name)!;
        return (
          `<resource><data encoding="base64">${encodeBase64(att.bytes)}</data>` +
          `<mime>${escapeXml(e.mime)}</mime>` +
          `<resource-attributes><file-name>${escapeXml(e.name)}</file-name></resource-attributes></resource>`
        );
      })
      .join("");
    out.push(
      `<note><title>${escapeXml(displayTitle(p))}</title>` +
        `<content><![CDATA[${cdata}]]></content>` +
        `<created>${time(known.created)}</created><updated>${time(known.updated)}</updated>` +
        tags +
        `<note-attributes>${reminder}<application-data key="postapad-id">${escapeXml(note.id.toUpperCase())}</application-data></note-attributes>` +
        resources +
        "</note>\n",
    );
  }
  out.push("</en-export>\n");
  return {
    files: [
      {
        path: `postapad-${importDate(ctx.now, ctx.offsetMinutes)}.enex`,
        bytes: encodeUtf8(out.join("")),
      },
    ],
    lossy,
  };
}
