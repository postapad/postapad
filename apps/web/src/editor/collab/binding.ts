// The editor ↔ live note document binding (docs/SYNC.md section 11). Loaded lazily with the CRDT library when a
// session starts; the editor knows only types.ts.
//
// - Local → document: each editor transaction that changes the body becomes one document transaction (origin
//   `local`) with the exact bytes the editor holds, line endings included (position-map.ts `localOps`).
// - Document → editor: every other body change (received updates, session undo/redo, a rebase) is applied as
//   whole-line exact replacements marked `remoteEdit`, outside the editor history (`remoteChanges`).
// - The locked prefix is always the materialized prefix of the document; metadata actions go through `setPrefix`.
// - IME: received updates and other incoming work wait in an `ImeQueue` while a composition is active and run in
//   order once the editor has read the committed text. The composing range is never rewritten.
// - Undo: a Y.UndoManager over `body` and `fm` that tracks only `local`; steps are grouped by `UndoGrouping`
//   (never by elapsed time: the capture timeout is infinite and only stopCapturing() starts a step).
// Invariant after every step outside a composition: editor text === editorPrefix(prefix) + body.
import { EditorSelection, type Transaction } from "@codemirror/state";
import * as Y from "yjs";
import {
  ORIGIN,
  ROOT,
  bodyOf,
  bodyString,
  editorPrefix,
  fmOf,
  materializedPrefix,
  setPrefix as setDocPrefix,
} from "@postapad/sync";
import { prefixReplace } from "../prefix-lock";
import { ImeQueue } from "./ime-queue";
import {
  PositionMap,
  REMOTE_HISTORY,
  diffOp,
  editorBody,
  editorBodyLength,
  editorPrefixText,
  localOps,
  remoteChanges,
  type BodyOp,
  type RemoteChanges,
} from "./position-map";
import {
  remoteEdit,
  type CollabAccess,
  type CollabBinder,
  type CollabHost,
  type CollabSession,
} from "./types";
import { UndoGrouping } from "./undo";

export interface CollabOptions {
  /** Initial policy (default "edit"). */
  access?: CollabAccess;
  /** The materialized prefix changed (remote metadata, undo): the app may update what depends on it (code mode). */
  onPrefix?: (prefix: string) => void;
  /**
   * The editor and the document disagreed after a change and were brought back in line ("local": the editor's
   * text was written to the document; "remote": the document's text was put in the editor). Diagnostics only:
   * this is a bug if it ever happens.
   */
  onRepair?: (where: "local" | "remote") => void;
}

/** The binder for `doc` (a replica synced from the hub, or the hub's own doc). */
export function collabBinder(doc: Y.Doc, options: CollabOptions = {}): CollabBinder {
  return { bind: (host) => new CollabBinding(doc, host, options) };
}

/** Selection stored with an undo step (relative positions survive later edits). */
interface StoredSelection {
  readonly anchor: Y.RelativePosition;
  readonly head: Y.RelativePosition;
}

const SEL = "selection";

/** Body changes of a text event, in body offsets before it (adjacent deletes and inserts merged). */
function deltaOps(
  delta: readonly { insert?: unknown; retain?: number; delete?: number }[],
): BodyOp[] {
  const ops: { from: number; to: number; insert: string }[] = [];
  let at = 0;
  const add = (to: number, insert: string) => {
    const last = ops[ops.length - 1];
    if (last?.to === at) {
      last.to = to;
      last.insert += insert;
    } else ops.push({ from: at, to, insert });
  };
  for (const d of delta) {
    if (d.retain !== undefined) at += d.retain;
    else if (d.delete !== undefined) {
      add(at + d.delete, "");
      at += d.delete;
    } else if (typeof d.insert === "string") add(at, d.insert);
    // Embeds are not text (the hub refuses them); they are not part of the body string either.
  }
  return ops;
}

export class CollabBinding implements CollabSession {
  private readonly body: Y.Text;
  private readonly fm: Y.Map<string>;
  private readonly fm0: Y.Map<unknown>;
  private readonly um: Y.UndoManager;
  private readonly ime: ImeQueue;
  private readonly grouping = new UndoGrouping();
  private readonly disconnect: () => void;
  /** Editor position of the body start, followed through every transaction. */
  private base: number;
  /** Set while this binding writes the document (its own body changes are not applied back). */
  private pushing = false;
  /** Set while this binding replaces the editor prefix. */
  private replacing = false;
  /** Someone else replaced the editor prefix: turn it into frontmatter changes after the update. */
  private adoptPrefix = false;
  private laterQueued = false;
  /** The updates of the newest waiting queue item, while that item is a batch of updates. */
  private tail: Uint8Array[] | null = null;
  /** Selection to store with the next new undo step. */
  private selBefore: StoredSelection | null = null;
  private detached = false;

  constructor(
    private readonly doc: Y.Doc,
    private readonly host: CollabHost,
    private readonly options: CollabOptions,
  ) {
    this.body = bodyOf(doc);
    this.fm = fmOf(doc);
    this.fm0 = doc.getMap(ROOT.fm0);
    this.base = host.bodyStart();
    this.ime = new ImeQueue(() => host.holdsRemote());
    this.um = new Y.UndoManager([this.body, this.fm], {
      trackedOrigins: new Set<unknown>([ORIGIN.local]),
      // Grouping is UndoGrouping's alone: a step ends only where stopCapturing() is called, never by a timeout.
      captureTimeout: Number.POSITIVE_INFINITY,
    });
    this.um.on("stack-item-added", this.onStackItemAdded);
    this.um.on("stack-item-popped", this.onStackItemPopped);
    this.body.observe(this.onBody);
    this.fm.observe(this.onFm);
    this.fm0.observe(this.onFm);
    this.disconnect = host.connect({
      transactions: (trs) => this.onTransactions(trs),
      compositionEnd: () => this.drain(),
    });
    host.setSessionUndo({ undo: () => this.undo(), redo: () => this.redo() });
    host.setPolicyReadOnly(options.access === "read");
    this.resetEditor();
  }

  // ---- CollabSession -------------------------------------------------------------------------------------------

  receive(update: Uint8Array): void {
    if (this.detached) {
      Y.applyUpdate(this.doc, update, ORIGIN.remote);
      return;
    }
    // Updates that wait behind a composition are merged into one queue item, so a composition that lasts long
    // cannot grow the queue by one item per frame. Y updates commute, so the merged one has the same effect; the
    // order against awareness and other deferred work is kept because only the newest waiting item is merged into.
    if (this.tail && this.ime.size > 0) {
      this.tail.push(update);
      return;
    }
    const batch = [update];
    this.tail = batch;
    this.ime.run(() => {
      if (this.tail === batch) this.tail = null;
      if (!this.detached) this.host.flushInput();
      applyBatch(this.doc, batch);
    });
  }

  defer(fn: () => void): void {
    if (this.detached) fn();
    else {
      this.tail = null; // later updates must stay behind this item
      this.ime.run(fn);
    }
  }

  pending(): number {
    return this.ime.size;
  }

  setAccess(access: CollabAccess): void {
    if (!this.detached) this.host.setPolicyReadOnly(access === "read");
  }

  setPrefix(prefix: string): boolean {
    if (this.detached) return false;
    this.um.stopCapturing();
    this.grouping.reset();
    const ok = setDocPrefix(this.doc, prefix, ORIGIN.local);
    this.um.stopCapturing(); // a metadata action is one step of its own
    return ok;
  }

  undo(): boolean {
    return this.step(false);
  }

  redo(): boolean {
    return this.step(true);
  }

  canUndo(): boolean {
    return this.um.canUndo();
  }

  canRedo(): boolean {
    return this.um.canRedo();
  }

  detach(): void {
    if (this.detached) return;
    this.detached = true;
    this.body.unobserve(this.onBody);
    this.fm.unobserve(this.onFm);
    this.fm0.unobserve(this.onFm);
    this.um.off("stack-item-added", this.onStackItemAdded);
    this.um.off("stack-item-popped", this.onStackItemPopped);
    this.um.destroy();
    this.disconnect();
    this.host.setSessionUndo(null);
    this.host.setPolicyReadOnly(false);
    // Waiting updates still belong to the document (the editor is no longer bound to it).
    this.ime.flushAll();
  }

  // ---- editor → document ---------------------------------------------------------------------------------------

  private onTransactions(trs: readonly Transaction[]): void {
    if (this.detached) return;
    for (const tr of trs) {
      if (!tr.docChanged) continue;
      const base0 = this.base;
      if (tr.annotation(prefixReplace)) {
        this.base = tr.changes.mapPos(base0, 1);
        this.grouping.map(tr.changes);
        if (!this.replacing) this.adoptPrefix = true;
        continue;
      }
      this.base = tr.changes.mapPos(base0, -1);
      if (tr.annotation(remoteEdit)) {
        this.grouping.map(tr.changes);
        continue;
      }
      this.pushLocal(tr, base0);
    }
    // Only a local body change can leave the editor ahead of the document. A prefix replacement changes no body
    // text: at attach the editor may still show other text, which resetEditor replaces with the document's.
    const last = trs[trs.length - 1];
    if (
      last?.docChanged &&
      !last.annotation(remoteEdit) &&
      !last.annotation(prefixReplace) &&
      this.body.length !== this.bodyLength()
    )
      this.repairLocal();
    if (this.adoptPrefix || this.ime.size > 0) this.afterUpdate();
  }

  private pushLocal(tr: Transaction, base0: number): void {
    const ops = localOps(tr, base0, this.base);
    if (ops.length === 0) return;
    if (this.grouping.next(tr)) {
      this.um.stopCapturing();
      this.selBefore = this.selectionOf(
        tr.startState.selection.main,
        new PositionMap(tr.startState),
        base0,
      );
    }
    this.write(ops);
  }

  /** Applies body changes (ascending, offsets before them) as one local document transaction. */
  private write(ops: readonly BodyOp[]): void {
    this.pushing = true;
    try {
      this.doc.transact(() => {
        for (let i = ops.length - 1; i >= 0; i--) {
          const op = ops[i]!;
          if (op.to > op.from) this.body.delete(op.from, op.to - op.from);
          if (op.insert) this.body.insert(op.from, op.insert);
        }
      }, ORIGIN.local);
    } finally {
      this.pushing = false;
      this.selBefore = null;
    }
  }

  /** The editor's body no longer matches the document after a local change: the editor's text wins. */
  private repairLocal(): void {
    const op = diffOp(bodyString(this.doc), editorBody(this.host.state(), this.base));
    if (!op) return;
    this.um.stopCapturing();
    this.write([op]);
    this.options.onRepair?.("local");
  }

  private afterUpdate(): void {
    if (this.laterQueued) return;
    this.laterQueued = true;
    this.host.later(() => {
      this.laterQueued = false;
      if (this.detached) return;
      if (this.adoptPrefix) {
        this.adoptPrefix = false;
        this.adoptEditorPrefix();
      }
      this.drain();
    });
  }

  /**
   * The editor prefix was replaced from outside the binding (the note binding showing stored metadata): the new
   * prefix becomes frontmatter changes, or the editor goes back to the document's prefix when it cannot.
   */
  private adoptEditorPrefix(): void {
    const shown = editorPrefixText(this.host.state(), this.base);
    const current = materializedPrefix(this.doc);
    if (shown === editorPrefix(current)) return;
    // The editor shows a closing `---` without a line break with one added (editorPrefix): the stored prefix may be
    // either form. Keep the form the document has now.
    const trimmed = shown.replace(/(\r\n|\r|\n)$/, "");
    const forms = [shown];
    if (trimmed !== shown && editorPrefix(trimmed) === shown) {
      if (/[\r\n]$/.test(current)) forms.push(trimmed);
      else forms.unshift(trimmed);
    }
    this.um.stopCapturing();
    this.grouping.reset();
    const ok = forms.some((p) => setDocPrefix(this.doc, p, ORIGIN.local));
    this.um.stopCapturing();
    if (!ok) this.syncPrefix();
  }

  // ---- document → editor ---------------------------------------------------------------------------------------

  private readonly onBody = (event: Y.YTextEvent): void => {
    if (this.pushing || this.detached) return;
    const ops = deltaOps(event.delta);
    const spec = remoteChanges(this.host.state(), this.base, ops);
    if (spec) this.dispatchRemote(spec);
    if (this.body.length !== this.bodyLength()) this.repairRemote();
  };

  private readonly onFm = (): void => {
    if (!this.detached) this.ime.run(() => this.syncPrefix());
  };

  private dispatchRemote(spec: RemoteChanges): void {
    this.host.dispatch({
      changes: spec.changes,
      effects: spec.effects,
      annotations: [remoteEdit.of(true), REMOTE_HISTORY],
    });
  }

  /** The editor body no longer matches the document after a remote change: the document's text wins. */
  private repairRemote(): void {
    const op = diffOp(editorBody(this.host.state(), this.base), bodyString(this.doc));
    const spec = op ? remoteChanges(this.host.state(), this.base, [op]) : null;
    if (spec) this.dispatchRemote(spec);
    this.options.onRepair?.("remote");
  }

  /** Shows the document's prefix in the editor when it differs. */
  private syncPrefix(): void {
    if (this.detached) return;
    const prefix = materializedPrefix(this.doc);
    const want = editorPrefix(prefix);
    if (editorPrefixText(this.host.state(), this.base) === want) return;
    this.replacing = true;
    try {
      this.host.replacePrefix(want);
    } finally {
      this.replacing = false;
    }
    this.options.onPrefix?.(prefix);
  }

  /** At attach: the editor shows exactly the document (prefix and body), changed through the remote path. */
  private resetEditor(): void {
    this.syncPrefix();
    const op = diffOp(editorBody(this.host.state(), this.base), bodyString(this.doc));
    const spec = op ? remoteChanges(this.host.state(), this.base, [op]) : null;
    if (spec) this.dispatchRemote(spec);
  }

  private drain(): void {
    if (this.detached || this.ime.size === 0 || this.host.holdsRemote()) return;
    this.ime.drain();
  }

  // ---- undo ----------------------------------------------------------------------------------------------------

  private step(isRedo: boolean): boolean {
    if (this.detached || this.host.isComposing()) return false;
    const state = this.host.state();
    this.selBefore = this.selectionOf(state.selection.main, new PositionMap(state), this.base);
    this.grouping.reset();
    try {
      return (isRedo ? this.um.redo() : this.um.undo()) !== null;
    } finally {
      this.selBefore = null;
      this.um.stopCapturing();
    }
  }

  private selectionOf(
    range: { anchor: number; head: number },
    map: PositionMap,
    base: number,
  ): StoredSelection {
    const b0 = map.stored(base);
    const rel = (pos: number) =>
      Y.createRelativePositionFromTypeIndex(
        this.body,
        Math.max(0, map.stored(Math.max(pos, base)) - b0),
      );
    return { anchor: rel(range.anchor), head: rel(range.head) };
  }

  private readonly onStackItemAdded = (event: { stackItem: { meta: Map<unknown, unknown> } }) => {
    if (this.selBefore && !event.stackItem.meta.has(SEL))
      event.stackItem.meta.set(SEL, this.selBefore);
  };

  /** After an undo / redo the caret goes back where it was before that step. */
  private readonly onStackItemPopped = (event: { stackItem: { meta: Map<unknown, unknown> } }) => {
    if (this.detached) return;
    const sel = event.stackItem.meta.get(SEL) as StoredSelection | undefined;
    if (!sel) return;
    const state = this.host.state();
    const map = new PositionMap(state);
    const b0 = map.stored(this.base);
    const toPos = (rel: Y.RelativePosition): number | null => {
      const abs = Y.createAbsolutePositionFromRelativePosition(rel, this.doc);
      if (abs?.type !== this.body) return null;
      return Math.max(this.base, map.pos(b0 + abs.index));
    };
    const anchor = toPos(sel.anchor);
    const head = toPos(sel.head);
    if (anchor === null || head === null) return;
    this.host.dispatch({
      selection: EditorSelection.single(anchor, head),
      scrollIntoView: true,
      annotations: [remoteEdit.of(true), REMOTE_HISTORY],
    });
  };

  private bodyLength(): number {
    return editorBodyLength(this.host.state(), this.base);
  }
}

/** Applies received updates as one (merged) update; when merging fails, one by one so none is lost. */
function applyBatch(doc: Y.Doc, batch: Uint8Array[]): void {
  if (batch.length === 1) {
    Y.applyUpdate(doc, batch[0]!, ORIGIN.remote);
    return;
  }
  let merged: Uint8Array | null = null;
  try {
    merged = Y.mergeUpdates(batch);
  } catch {
    merged = null;
  }
  if (merged) Y.applyUpdate(doc, merged, ORIGIN.remote);
  else for (const u of batch) Y.applyUpdate(doc, u, ORIGIN.remote);
}
