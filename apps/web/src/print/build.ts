// Reads the notes a print needs and arranges them into sections (the notes store is read in a fixed order: the note,
// then each linked note one after the other).
import { splitNoteSource, type NoteLinkTarget, type Ulid } from "@postapad/core";
import { codeModeOf, markdownBodyOf } from "../editor/code-mode";
import { t } from "../i18n";
import { flattenWithNotes } from "../note-embed/vault";
import { flushPending, getEntry, getText, resolveLink } from "../notes";
import {
  fencedCode,
  linkedNoteIds,
  normalizeEol,
  startsWithTitle,
  type PrintOptions,
} from "./plan";

/** One note of a print. */
export interface PrintSection {
  readonly id: string;
  /** The heading to print above the note, or null when none is added. */
  readonly title: string | null;
  /** What to draw (Markdown; a code note is already one fenced block). */
  readonly markdown: string;
  /** Starts on a new page. */
  readonly pageBreak: boolean;
}

const displayTitle = (id: string): string => {
  const e = getEntry(id);
  return e === undefined || e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
};

/** The text of one note as it prints: its body, or one fenced block for a code note. */
async function noteMarkdown(id: string, inline: boolean): Promise<string> {
  await flushPending(id);
  const { text } = await getText(id);
  const body = splitNoteSource(text).body;
  const code = codeModeOf(text);
  if (code !== false) return fencedCode(body, typeof code === "string" ? code : null);
  if (!inline) return body;
  const flat = await flattenWithNotes(
    { key: id, id: id as Ulid, trashed: false, code: false, body },
    body,
  );
  return flat.text;
}

/** The sections of a print of the note `rootId`: the note first, then (mode "after") the notes it links to. */
export async function buildPrintSections(
  rootId: string,
  opts: PrintOptions,
): Promise<PrintSection[]> {
  const markdown = normalizeEol(await noteMarkdown(rootId, opts.linked === "inline"));
  const title = displayTitle(rootId);
  const sections: PrintSection[] = [
    {
      id: rootId,
      title: opts.title && !startsWithTitle(markdown, title) ? title : null,
      markdown,
      pageBreak: false,
    },
  ];
  if (opts.linked !== "after") return sections;
  await flushPending(rootId);
  const { text } = await getText(rootId);
  const resolve = (target: NoteLinkTarget) => resolveLink(target);
  for (const id of linkedNoteIds(markdownBodyOf(text), resolve, rootId)) {
    if (getEntry(id) === undefined) continue;
    const md = normalizeEol(await noteMarkdown(id, false));
    const name = displayTitle(id);
    sections.push({
      id,
      title: startsWithTitle(md, name) ? null : name,
      markdown: md,
      pageBreak: opts.pageBreaks,
    });
  }
  return sections;
}
