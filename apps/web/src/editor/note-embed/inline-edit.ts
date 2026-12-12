// "Edit inline": a block note embed drawn as an editor of the embedded note itself (settings `noteEmbedEdit`). What
// is typed there is saved to that note through its own binding (save path, pending mirror, revisions, edit lock),
// never into the note that holds the embed. The editor module only draws the frame; the app installs the factory
// that mounts the inner editor (note-embed/inline-editor.ts), as it installs the embed host. No CodeMirror value is
// imported here: the editor pane loads this module before the editor chunk.
import type { EditorView } from "@codemirror/view";

/** What the frame hands to the factory. */
export interface InlineEditRequest {
  /** The embed's id as written, its anchor (heading) or null, and the embed source. */
  readonly id: string;
  readonly anchor: string | null;
  readonly source: string;
  /** The editor holding the embed line (the outer editor). */
  readonly outer: EditorView;
  /** Where the inner editor goes. */
  readonly body: HTMLElement;
  /** A line under the header for reasons (read-only, conflict) and their buttons. */
  readonly status: HTMLElement;
  /** The note's title shown in the header (the factory keeps it current). */
  readonly title: HTMLElement;
}

export interface InlineEditMount {
  /** Writes what is pending, then releases the inner editor and its note. */
  destroy(): void;
}

/** Mounts an inner editor, or returns null when this embed is not editable here (the read-only box is drawn). */
export type InlineEditFactory = (req: InlineEditRequest) => InlineEditMount | null;

let on = false;
let factory: InlineEditFactory | undefined;

/** True when block note embeds are drawn as editors (setting on and a factory installed). */
export const getNoteEmbedEdit = (): boolean => on && factory !== undefined;

export function setNoteEmbedEdit(value: boolean): void {
  on = value;
}

export function setInlineEditFactory(f: InlineEditFactory | undefined): void {
  factory = f;
}

export const getInlineEditFactory = (): InlineEditFactory | undefined => factory;

/** The class of the element holding an inner editor. */
export const INLINE_EDIT_BODY_CLASS = "cm-noteembed-editbody";

/**
 * True when `target` is inside an inner editor drawn within `editorDom` (not when `editorDom` is itself that inner
 * editor): keys, paste and composition events there belong to the inner editor, never to the outer one.
 */
export function inInnerEditor(target: EventTarget | null, editorDom: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const box = target.closest(`.${INLINE_EDIT_BODY_CLASS}`);
  return box !== null && box !== editorDom && editorDom.contains(box);
}
