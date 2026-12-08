// Label and note-link chips inside a table cell drawn by the table widget (Full mode). Display only: the cell's text is
// never changed, and a focused cell shows its raw source as before. Pure parse (`cellChips`, unit-tested) plus a DOM
// builder that only uses createElement / textContent.
import { findLabelMatches, findNoteLinks } from "@postapad/core";
import type { LabelStyle } from "../live-preview";
import { NOTE_LINK_CLASS } from "../links/link-chips";
import type { LinkResolver } from "../links/link-resolver";

/** What a cell needs to draw its chips. */
export interface CellChipCtx {
  labels: readonly LabelStyle[];
  resolve: LinkResolver | undefined;
}

export interface CellChip {
  from: number;
  to: number;
  /** The text the chip shows. */
  text: string;
  cls: string;
}

/** The chips of one cell's stored text, in order, none overlapping. A link's label-like text stays inside the link. */
export function cellChips(text: string, ctx: CellChipCtx): CellChip[] {
  const out: CellChip[] = [];
  if (!text.includes("[")) return out;
  if (text.includes("[["))
    for (const l of findNoteLinks(text)) {
      const own = l.text ?? "";
      const shown =
        own || (ctx.resolve?.title && l.target.kind === "id" ? ctx.resolve.title(l.target) : null);
      if (!shown) continue; // nothing to show instead of the source: keep the source visible
      const state = ctx.resolve ? ctx.resolve(l.target) : "ok";
      out.push({
        from: l.from,
        to: l.to,
        text: shown,
        cls: `${NOTE_LINK_CLASS} ${NOTE_LINK_CLASS}-${state}`,
      });
    }
  if (ctx.labels.length) {
    const color = new Map(ctx.labels.map((l) => [l.name, l.color]));
    const local = new Set(ctx.labels.filter((l) => l.local).map((l) => l.name));
    for (const m of findLabelMatches(text, [...color.keys()])) {
      const from = m.wrap?.from ?? m.from;
      const to = m.wrap?.to ?? m.to;
      if (out.some((c) => c.from < to && c.to > from)) continue;
      out.push({
        from,
        to,
        text: m.name,
        cls: `cm-md-label cm-md-label-${color.get(m.name) ?? "gray"}${local.has(m.name) ? " cm-md-label-local" : ""}${m.resolved ? " cm-md-label-done" : ""}`,
      });
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

/** A key that changes when anything the chips of `texts` look like changes (a widget is redrawn only then). */
export function chipsSignature(texts: readonly string[], ctx: CellChipCtx): string {
  return texts
    .map((t) => cellChips(t, ctx))
    .map((cs) => cs.map((c) => `${c.from}:${c.to}:${c.cls}:${c.text}`).join(","))
    .join("|");
}

/** Append the chips of `chips` and the text between them (drawn by `plain`) to `parent`. */
export function renderWithChips(
  parent: HTMLElement,
  text: string,
  chips: readonly CellChip[],
  plain: (parent: HTMLElement, s: string) => void,
): void {
  let at = 0;
  for (const c of chips) {
    if (c.from > at) plain(parent, text.slice(at, c.from));
    const el = parent.ownerDocument.createElement("span");
    el.className = c.cls;
    el.textContent = c.text;
    parent.appendChild(el);
    at = c.to;
  }
  if (at < text.length) plain(parent, text.slice(at));
}
