// What a print holds, DOM-free and unit-tested: the options, which notes a note links to (in the order they first
// appear), and the plain-text helpers the print sections use. The notes themselves are read in build.ts.
import { findLinks, type NoteLinkTarget } from "@postapad/core";

/** What happens to the notes a note links to or embeds. */
export type LinkedMode =
  /** This note only; its embedded notes stay as links. */
  | "none"
  /** This note, then the notes it links to or embeds, one after the other. */
  | "after"
  /** This note with its embedded notes written out in place, as one document. */
  | "inline";

export interface PrintOptions {
  linked: LinkedMode;
  /** The note's title as a heading above it (not when its text already starts with that heading). */
  title: boolean;
  /** "Printed on <date>" above the note. */
  date: boolean;
  /** Each appended note starts on a new page. */
  pageBreaks: boolean;
}

export const DEFAULT_PRINT_OPTIONS: PrintOptions = {
  linked: "inline",
  title: false,
  date: false,
  pageBreaks: true,
};

const MODES: readonly LinkedMode[] = ["none", "after", "inline"];

/** Options read from stored JSON, field by field; anything unknown or missing is the default. */
export function normalizePrintOptions(raw: unknown): PrintOptions {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_PRINT_OPTIONS;
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
  return {
    linked: MODES.find((m) => m === o.linked) ?? d.linked,
    title: bool(o.title, d.title),
    date: bool(o.date, d.date),
    pageBreaks: bool(o.pageBreaks, d.pageBreaks),
  };
}

/** How a link target resolves, as far as printing needs to know. */
export type ResolveTarget = (target: NoteLinkTarget) => {
  readonly state: string;
  readonly keys: readonly string[];
};

/**
 * The notes a body links to or embeds, as ids in the order they first appear: only links that resolve to one note
 * outside the Trash, never `self`, never twice. Quotes (a link that cites its target) are not followed.
 */
export function linkedNoteIds(body: string, resolve: ResolveTarget, self: string): string[] {
  if (!body.includes("[[")) return [];
  const found = findLinks(body);
  const refs: { from: number; target: NoteLinkTarget }[] = [];
  for (const l of found.notes) if (!l.quote) refs.push({ from: l.from, target: l.target });
  for (const e of found.noteEmbeds) refs.push({ from: e.from, target: { kind: "id", id: e.id } });
  refs.sort((a, b) => a.from - b.from);
  const out: string[] = [];
  const seen = new Set<string>([self.toUpperCase()]);
  for (const r of refs) {
    const res = resolve(r.target);
    const key = res.keys[0];
    if (res.state !== "ok" || key === undefined) continue;
    const id = key.toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(key);
  }
  return out;
}

/** A code note's text as one fenced block (display only), the fence longer than any backtick run inside. */
export function fencedCode(body: string, language: string | null): string {
  let longest = 0;
  for (const m of body.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language ?? ""}\n${body.replace(/\s+$/, "")}\n${fence}\n`;
}

/** Line endings of every kind as "\n": the renderer reads one kind. */
export const normalizeEol = (s: string): string => s.replace(/\r\n?/g, "\n");

/** Whether the first line with text of `markdown` is a heading that says `title` (then no heading is added). */
export function startsWithTitle(markdown: string, title: string): boolean {
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (line.trim() === "") continue;
    const m = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    return m !== null && m[1]!.trim().normalize("NFC") === title.trim().normalize("NFC");
  }
  return false;
}
