// Contracts between the editor and the live-session binding (docs/SYNC.md section 11). No CRDT library here: the
// editor imports only this file and undo.ts, so the CRDT code (binding.ts and Yjs) stays in its own chunk, loaded
// when a session starts.
import {
  Annotation,
  type EditorState,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import type { UndoHandler } from "./undo";

/** Marks editor transactions that carry changes from the live document (remote edits, session undo/redo). */
export const remoteEdit = Annotation.define<boolean>();

/** What the hub's policy allows this participant on the note. */
export type CollabAccess = "edit" | "read";

/** The binding's view of editor events. */
export interface CollabListener {
  /** After every editor update: all of its transactions, in order. Called inside the update; never dispatch here. */
  transactions(trs: readonly Transaction[]): void;
  /** A composition (or another state that holds remote changes) ended and the editor has read its text. */
  compositionEnd(): void;
}

/** What the editor lends the binding. The CodeMirror editor implements it; tests use a state-only fake. */
export interface CollabHost {
  /** The current editor state. */
  state(): EditorState;
  dispatch(spec: TransactionSpec): void;
  /** Editor position where the body starts (the end of the locked prefix). */
  bodyStart(): number;
  /** Replace the locked prefix (BOM + frontmatter, editor form) in place; body, caret and history stay. */
  replacePrefix(prefix: string): void;
  /** A composition is active (or has started and not ended). */
  isComposing(): boolean;
  /**
   * Incoming changes must wait now: a composition is active, or the editor is in a state a remote change would
   * disturb (a full-mode table cell being edited). `connect`'s `compositionEnd` is called when that state ends.
   */
  holdsRemote(): boolean;
  /** Start delivering editor events to `listener`. Returns the function that stops it. */
  connect(listener: CollabListener): () => void;
  /** Run `fn` once the current editor update is over (a microtask in the browser). */
  later(fn: () => void): void;
  /** Let the editor read any input the browser has not handed over yet, before a remote change is applied. */
  flushInput(): void;
  /** Session undo on (`handler`: the editor history is switched off) or off (null: a fresh editor history). */
  setSessionUndo(handler: UndoHandler | null): void;
  /** Read-only because of the session policy (kept apart from the editor's other read-only reasons). */
  setPolicyReadOnly(readOnly: boolean): void;
}

/** A live note session bound to the editor. */
export interface CollabSession {
  /**
   * Apply an update received from the hub (a sync step 2 or update payload). Held back while a composition is
   * active and applied in arrival order afterwards.
   */
  receive(update: Uint8Array): void;
  /** Run other incoming work (awareness) in the same order and under the same composition rule. */
  defer(fn: () => void): void;
  /** Number of incoming items waiting for a composition to end. */
  pending(): number;
  /** The hub's policy for this participant: "read" makes the editor read-only; remote edits still apply. */
  setAccess(access: CollabAccess): void;
  /**
   * Metadata action: the new prefix (computed with the core frontmatter edit on the materialized text) becomes
   * per-key frontmatter changes. False, and nothing changes, when it cannot be expressed per key.
   */
  setPrefix(prefix: string): boolean;
  /** Undo / redo this participant's own changes only. False when there was nothing to undo / redo. */
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  /** End the binding: the editor keeps its text and gets a fresh history; waiting updates go to the document. */
  detach(): void;
}

/** Created by the lazily loaded binding module (binding.ts: `collabBinder`); the editor calls `bind`. */
export interface CollabBinder {
  bind(host: CollabHost): CollabSession;
}
