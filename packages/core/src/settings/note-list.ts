// The dual-pane note list: when the sidebar is wide, two lists sit side by side. Which list each pane shows, which
// facts a row of a pane shows, and the width rule that switches the layout. Pure and DOM-free.

/** What a pane shows: a group picker with that group's notes, every note, the latest edited, or the pinned notes. */
export const PANE_KINDS = ["group", "all", "recent", "pinned"] as const;
export type PaneKind = (typeof PANE_KINDS)[number];

export interface NoteListPanes {
  left: PaneKind;
  right: PaneKind;
}
export const DEFAULT_NOTE_LIST_PANES: Readonly<NoteListPanes> = { left: "group", right: "all" };

/** The facts a row can show under its title (in this order). */
export const NOTE_LIST_FIELDS = ["group", "modified", "created", "labels"] as const;
export type NoteListField = (typeof NOTE_LIST_FIELDS)[number];
export const DEFAULT_NOTE_LIST_FIELDS: readonly NoteListField[] = ["group", "modified"];

/** `auto`: two panes when the sidebar is wide enough; `off`: always one list. */
export const NOTE_LIST_DUAL = ["auto", "off"] as const;
export type NoteListDual = (typeof NOTE_LIST_DUAL)[number];

/** Sidebar width (layout px) from which two panes show, and from which the left pane is narrower than the right. */
export const DUAL_MIN_WIDTH = 560;
export const DUAL_WIDE_WIDTH = 760;
/** Pane width from which a row's facts sit on the title's line, right-aligned. */
export const INLINE_FIELDS_WIDTH = 420;
/** The editor keeps at least this much room when the sidebar is widened. */
export const EDITOR_MIN_WIDTH = 480;

export type DualLayout = "single" | "half" | "wide";

/** The layout for a sidebar width: a pure function of the width alone. */
export function dualLayout(width: number): DualLayout {
  if (!Number.isFinite(width) || width < DUAL_MIN_WIDTH) return "single";
  return width < DUAL_WIDE_WIDTH ? "half" : "wide";
}

const isKind = (v: unknown): v is PaneKind =>
  typeof v === "string" && (PANE_KINDS as readonly string[]).includes(v);

export function normalizeNoteListPanes(v: unknown): NoteListPanes {
  const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return {
    left: isKind(o.left) ? o.left : DEFAULT_NOTE_LIST_PANES.left,
    right: isKind(o.right) ? o.right : DEFAULT_NOTE_LIST_PANES.right,
  };
}

/** Known fields only, once each, in the canonical order. A list that is not an array is the default; `[]` is kept. */
export function normalizeNoteListFields(v: unknown): NoteListField[] {
  if (!Array.isArray(v)) return [...DEFAULT_NOTE_LIST_FIELDS];
  const given = new Set(v as unknown[]);
  return NOTE_LIST_FIELDS.filter((f) => given.has(f));
}

export function normalizeNoteListDual(v: unknown): NoteListDual {
  return (NOTE_LIST_DUAL as readonly unknown[]).includes(v) ? (v as NoteListDual) : "auto";
}
