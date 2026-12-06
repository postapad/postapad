// How the editor learns what a note embed shows. The editor never imports the notes store: the app installs a host
// once (note-embed/app-host.ts) and the widget asks it, as the link chips ask the link resolver.
import type { EmbedSkipReason } from "@postapad/core";
import type { RenderAction, RenderOptions } from "../../render/tree";

/** What one block note embed shows now. */
export interface EmbedContent {
  /** The Markdown to draw: the embedded content with its own embeds already expanded. Empty when not expanded. */
  readonly markdown: string;
  /** Why the content is not shown (FORMAT.md 6.6), or null when it is. */
  readonly reason: EmbedSkipReason | null;
  /** The target's current title, or null (missing, untitled). */
  readonly title: string | null;
  /** What the content depends on (note id -> signature), to notice when it changed. */
  readonly deps: ReadonlyMap<string, string>;
}

export interface NoteEmbedHost {
  /** Reads the notes the embed needs and flattens them. `source` is the embed as written, `rootId` the open note. */
  load(source: string, rootId: string | null): Promise<EmbedContent>;
  /** True when something `deps` was taken from has changed since. */
  changed(deps: ReadonlyMap<string, string>): boolean;
  /** Called when the notes store changes. Returns an unsubscribe function. */
  subscribe(fn: () => void): () => void;
  /** The id of the note open in the editor, or null. */
  rootId(): string | null;
  /** Opens a note (with the reason shown when it cannot be). */
  open(id: string, anchor: string | null): void;
  /** Options for the shared renderer (defined labels, link states and titles); `interactive` makes items clickable. */
  renderOptions(interactive?: boolean): RenderOptions;
  /**
   * Writes a checkbox or label toggle made inside a box back to the note it came from. `ordinal` is the position of
   * the item among the items of its kind drawn in the box. Resolves to the message to show, or null on success.
   */
  toggle(
    kind: "task" | "label",
    ordinal: number,
    content: { markdown: string; deps: ReadonlyMap<string, string> },
    source: string,
  ): Promise<string | null>;
  /** A click inside the drawn content (note link, outside link). */
  onAction(action: RenderAction, event: Event): void;
}

let current: NoteEmbedHost | undefined;

/** Install (or remove) the host the embed widgets use. Without one, note embeds stay as text. */
export function setNoteEmbedHost(host: NoteEmbedHost | undefined): void {
  current = host;
}

export const getNoteEmbedHost = (): NoteEmbedHost | undefined => current;
