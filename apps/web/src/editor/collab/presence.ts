// Presence of the other participants of a live note: who is here, where their caret and selection are
// (docs/SYNC.md sections 10.4 and 11). y-protocols awareness over the note's replica; the hub rewrites `user`.
//
// Rules this file keeps:
// - Awareness never touches the note document.
// - Incoming awareness goes through the session's composition queue, like incoming text (applied in order, after
//   the local composition has ended).
// - While the local user composes, nothing in the editor's decoration set is replaced; it is rebuilt when the
//   composition has ended. A peer that composes (`typing`) has no caret or selection shown until they finish.
// - Remote carets and selections are decorations only: they never change the text, the local selection or history.
// - A peer's `user.color` is only an author slot name ("author-3"), never CSS.
import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { bodyOf } from "@postapad/sync";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  authorClass,
  authorColorId,
  authorSlot,
  freeAuthorSlot,
  parseAuthorColor,
} from "./authors";
import "./presence.css";
import { PositionMap } from "./position-map";
import type { CollabBinder, CollabHost, CollabSession } from "./types";

export interface PresenceSelf {
  readonly deviceId: string;
  /** The name shown to others (the hub replaces it with the authenticated one). */
  readonly name: string;
}

/** One participant (one replica of the note) as the participant bar shows it. */
export interface Participant {
  readonly clientId: number;
  readonly deviceId: string;
  readonly name: string;
  /** Author colour slot, 1..AUTHOR_COUNT. */
  readonly slot: number;
  /** Composing with an IME: the caret is hidden while this is true. */
  readonly typing: boolean;
  readonly self: boolean;
}

export interface PresenceOptions {
  /** The note's replica (a guest's, or the hub's own document). */
  readonly doc: Y.Doc;
  readonly host: CollabHost;
  readonly session: Pick<CollabSession, "defer">;
  readonly self: PresenceSelf;
  /** Send a y-protocols awareness update to the hub (the session adds the note id and the channel). */
  send(update: Uint8Array): void;
  /**
   * Runs `fn` once the next awareness update may go out (default: after `PRESENCE_SEND_INTERVAL_MS`). States set in
   * between are not sent; the last of them goes out then. Tests pass their own scheduler.
   */
  readonly throttle?: (fn: () => void) => void;
}

/**
 * At most one awareness update per this interval: holding an arrow key or typing with an IME changes the selection
 * many times a second, and every update costs the hub a fan-out (and counts in its rate window). The latest state
 * always goes out at the end of an interval, so peers see where the caret came to rest.
 */
export const PRESENCE_SEND_INTERVAL_MS = 50;

const defaultThrottle = (fn: () => void): void => {
  setTimeout(fn, PRESENCE_SEND_INTERVAL_MS);
};

export interface Presence {
  /** An awareness update from the hub. Held back while a composition is active. */
  receive(update: Uint8Array): void;
  /** Send the local state again (after a reconnect, or when a new subscriber needs it). */
  announce(): void;
  /** The editor changed (selection, text or composition state). The editor extension calls this; tests may too. */
  editorChanged(): void;
  /** Everyone in the note, this participant first, then by client id. */
  participants(): Participant[];
  /** Called after the participant list changed. Returns the function that stops it. */
  subscribe(fn: () => void): () => void;
  /** Leave: tells the hub, removes every remote decoration. */
  destroy(): void;
}

const MAX_NAME = 80;

interface Cursor {
  anchor: Y.RelativePosition;
  head: Y.RelativePosition;
}

// ---- the editor side: one decoration set, replaced as a whole ----

const setRemote = StateEffect.define<DecorationSet>();

const remoteField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let v = tr.docChanged ? value.map(tr.changes) : value;
    for (const e of tr.effects) if (e.is(setRemote)) v = e.value;
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

class CaretWidget extends WidgetType {
  constructor(
    private readonly name: string,
    private readonly slot: number,
  ) {
    super();
  }
  override eq(other: CaretWidget): boolean {
    return other.name === this.name && other.slot === this.slot;
  }
  override toDOM(): HTMLElement {
    const caret = document.createElement("span");
    caret.className = `cm-remote-caret ${authorClass(this.slot)}`;
    const flag = document.createElement("span");
    flag.className = "cm-remote-flag";
    flag.textContent = this.name; // textContent: a name is never markup
    caret.append(flag);
    return caret;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

// ---- the controller ----

export function createPresence(options: PresenceOptions): Presence {
  return new PresenceController(options);
}

class PresenceController implements Presence {
  private readonly awareness: Awareness;
  private readonly body: Y.Text;
  private readonly listeners = new Set<() => void>();
  private slot = 1;
  private readonly notify = () => this.editorChanged();
  private sentKey = "";
  private publishQueued = false;
  private refreshQueued = false;
  private waiting = false;
  /** An awareness update went out in the current interval; another one waits for its end. */
  private cooling = false;
  /** A local state was set during the interval and is not sent yet. */
  private unsent = false;
  private destroyed = false;
  private attached = false;
  private lastDecos: DecorationSet = Decoration.none;

  constructor(private readonly o: PresenceOptions) {
    this.awareness = new Awareness(o.doc);
    this.body = bodyOf(o.doc);
    this.awareness.on("update", this.onUpdate);
    this.awareness.on("change", this.onChange);
    this.slot = freeAuthorSlot(o.self.deviceId, this.remoteSlots());
    this.attach();
    this.publish(true);
  }

  // ---- the session's side ----

  receive(update: Uint8Array): void {
    this.o.session.defer(() => {
      if (this.destroyed) return;
      try {
        applyAwarenessUpdate(this.awareness, update, "remote");
      } catch {
        // A malformed update (the hub checks them) changes nothing.
      }
    });
  }

  announce(): void {
    if (this.destroyed) return;
    this.sentKey = "";
    this.publish(true);
  }

  participants(): Participant[] {
    const out: Participant[] = [];
    const own = this.awareness.clientID;
    for (const [clientId, state] of this.awareness.getStates()) {
      const p = this.parse(clientId, state);
      if (p) out.push(clientId === own ? { ...p, self: true } : p);
    }
    return out.sort((a, b) => Number(b.self) - Number(a.self) || a.clientId - b.clientId);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.awareness.setLocalState(null); // sends the leave
    this.awareness.off("update", this.onUpdate);
    this.awareness.off("change", this.onChange);
    this.awareness.destroy();
    this.listeners.clear();
    this.o.host.later(() => {
      try {
        this.o.host.dispatch({ effects: setRemote.of(Decoration.none) });
      } catch {
        // The editor is gone.
      }
    });
  }

  // ---- awareness events ----

  private readonly onUpdate = (
    ev: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin !== "local") return;
    const own = this.awareness.clientID;
    if (![...ev.added, ...ev.updated, ...ev.removed].includes(own)) return;
    // The leave goes out at once: nothing comes after it.
    if (this.destroyed) {
      this.o.send(encodeAwarenessUpdate(this.awareness, [own]));
      return;
    }
    if (this.cooling) {
      this.unsent = true;
      return;
    }
    this.sendOwn();
  };

  /** Sends the current local state, then holds further ones until the interval has passed (latest wins). */
  private sendOwn(): void {
    this.unsent = false;
    this.cooling = true;
    this.o.send(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
    (this.o.throttle ?? defaultThrottle)(() => {
      this.cooling = false;
      if (this.unsent && !this.destroyed) this.sendOwn();
    });
  }

  private readonly onChange = (): void => {
    if (this.destroyed) return;
    this.resolveSlotClash();
    for (const fn of [...this.listeners]) fn();
    this.scheduleRefresh();
  };

  // ---- the editor extension ----

  /** Add the decoration field and the update hook to the editor (once). */
  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    const notify = this.notify;
    const ext: Extension = [
      remoteField,
      ViewPlugin.fromClass(
        class {
          update(u: ViewUpdate) {
            if (u.docChanged || u.selectionSet) notify();
          }
        },
      ),
      // The composing state has no update of its own: DOM events tell the controller.
      EditorView.domEventHandlers({
        compositionstart: () => {
          notify();
        },
        compositionend: () => {
          notify();
        },
      }),
    ];
    this.o.host.dispatch({ effects: StateEffect.appendConfig.of(ext) });
  }

  editorChanged(): void {
    if (this.destroyed) return;
    this.schedulePublish();
    this.scheduleRefresh();
  }

  // ---- publishing the local state ----

  private schedulePublish(): void {
    if (this.publishQueued) return;
    this.publishQueued = true;
    // After the editor update: the binding has written the editor's change to the document by then.
    this.o.host.later(() => {
      this.publishQueued = false;
      if (!this.destroyed) this.publish(false);
    });
  }

  private publish(force: boolean): void {
    const host = this.o.host;
    const typing = host.isComposing();
    const cursor = this.localCursor();
    const user = {
      deviceId: this.o.self.deviceId,
      name: this.o.self.name,
      color: authorColorId(this.slot),
    };
    const state = { user, cursor, typing };
    const key = JSON.stringify(state);
    if (!force && key === this.sentKey) return;
    this.sentKey = key;
    this.awareness.setLocalState(state);
    if (typing) this.waitForComposition();
  }

  /** The state says "typing" until the composition has ended: publish again then (queued behind it). */
  private waitForComposition(): void {
    if (this.waiting) return;
    this.waiting = true;
    this.o.session.defer(() => {
      this.waiting = false;
      if (this.destroyed) return;
      this.publish(false);
      this.refresh();
    });
  }

  private localCursor(): { anchor: unknown; head: unknown } {
    const st = this.o.host.state();
    const map = new PositionMap(st);
    const base = this.o.host.bodyStart();
    const b0 = map.stored(base);
    const rel = (pos: number) =>
      Y.createRelativePositionFromTypeIndex(
        this.body,
        Math.max(0, map.stored(Math.max(pos, base)) - b0),
      );
    const sel = st.selection.main;
    return relToJson({ anchor: rel(sel.anchor), head: rel(sel.head) });
  }

  // ---- showing the others ----

  private scheduleRefresh(): void {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    this.o.host.later(() => {
      this.refreshQueued = false;
      this.refresh();
    });
  }

  private refresh(): void {
    if (this.destroyed) return;
    if (this.o.host.holdsRemote()) {
      // A composition (or a table cell edit) is active: leave the decorations as they are and rebuild after.
      this.waitForComposition();
      return;
    }
    const decos = this.buildDecorations();
    if (sameSet(decos, this.lastDecos)) return;
    this.lastDecos = decos;
    this.o.host.dispatch({ effects: setRemote.of(decos) });
  }

  private buildDecorations(): DecorationSet {
    const state = this.o.host.state();
    const map = new PositionMap(state);
    const base = this.o.host.bodyStart();
    const b0 = map.stored(base);
    const limit = state.doc.length;
    const toPos = (rel: Y.RelativePosition): number | null => {
      let abs: Y.AbsolutePosition | null;
      try {
        abs = Y.createAbsolutePositionFromRelativePosition(rel, this.o.doc);
      } catch {
        return null; // a peer's position that names nothing in this document
      }
      if (abs?.type !== this.body) return null;
      return Math.min(limit, Math.max(base, map.pos(b0 + abs.index)));
    };
    const ranges: Range<Decoration>[] = [];
    const own = this.awareness.clientID;
    for (const [clientId, raw] of this.awareness.getStates()) {
      if (clientId === own) continue;
      const p = this.parse(clientId, raw);
      if (!p || p.typing) continue; // composing: no caret or selection until the peer has finished
      const cursor = parseCursor((raw as { cursor?: unknown }).cursor);
      if (!cursor) continue;
      const anchor = toPos(cursor.anchor);
      const head = toPos(cursor.head);
      if (anchor === null || head === null) continue;
      if (anchor !== head) {
        ranges.push(
          Decoration.mark({ class: `cm-remote-sel ${authorClass(p.slot)}` }).range(
            Math.min(anchor, head),
            Math.max(anchor, head),
          ),
        );
      }
      ranges.push(
        Decoration.widget({ widget: new CaretWidget(p.name, p.slot), side: 1 }).range(head),
      );
    }
    return Decoration.set(ranges, true);
  }

  // ---- helpers ----

  private parse(clientId: number, raw: unknown): Participant | null {
    if (typeof raw !== "object" || raw === null) return null;
    const s = raw as { user?: unknown; typing?: unknown };
    const u = s.user as { deviceId?: unknown; name?: unknown; color?: unknown } | null | undefined;
    if (typeof u !== "object" || u === null) return null;
    if (typeof u.deviceId !== "string" || typeof u.name !== "string") return null;
    return {
      clientId,
      deviceId: u.deviceId,
      name: u.name.slice(0, MAX_NAME),
      slot: parseAuthorColor(u.color) ?? authorSlot(u.deviceId),
      typing: s.typing === true,
      self: false,
    };
  }

  private remoteSlots(): Set<number> {
    const taken = new Set<number>();
    for (const p of this.participants()) if (!p.self) taken.add(p.slot);
    return taken;
  }

  /** Two devices that joined at the same moment chose the same slot: the one with the larger device id moves. */
  private resolveSlotClash(): void {
    const mine = this.o.self.deviceId;
    const clash = this.participants().some(
      (p) => !p.self && p.slot === this.slot && p.deviceId !== mine && p.deviceId < mine,
    );
    if (!clash) return;
    const next = freeAuthorSlot(mine, this.remoteSlots());
    if (next === this.slot) return;
    this.slot = next;
    this.publish(true);
  }
}

function relToJson(c: Cursor): { anchor: unknown; head: unknown } {
  return {
    anchor: Y.relativePositionToJSON(c.anchor),
    head: Y.relativePositionToJSON(c.head),
  };
}

const isId = (v: unknown): boolean => {
  if (typeof v !== "object" || v === null) return false;
  const { client, clock } = v as { client?: unknown; clock?: unknown };
  return (
    Number.isSafeInteger(client) &&
    (client as number) >= 0 &&
    Number.isSafeInteger(clock) &&
    (clock as number) >= 0
  );
};

/**
 * A relative position as JSON from a peer (untrusted): `item`, `type` and `tname` are each absent or well formed,
 * at least one is present, and `assoc` is an integer when given.
 */
function isRelJson(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const { item, type, tname, assoc } = v as Record<string, unknown>;
  if (assoc != null && !Number.isSafeInteger(assoc)) return false;
  if (item != null && !isId(item)) return false;
  if (type != null && !isId(type)) return false;
  if (tname != null && typeof tname !== "string") return false;
  return item != null || type != null || tname != null;
}

function parseCursor(raw: unknown): Cursor | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as { anchor?: unknown; head?: unknown };
  if (!isRelJson(c.anchor) || !isRelJson(c.head)) return null;
  try {
    return {
      anchor: Y.createRelativePositionFromJSON(c.anchor),
      head: Y.createRelativePositionFromJSON(c.head),
    };
  } catch {
    return null;
  }
}

/** Same decorations (position, kind and content): no need to redraw. */
function sameSet(a: DecorationSet, b: DecorationSet): boolean {
  if (a === b) return true;
  const ia = a.iter();
  const ib = b.iter();
  while (ia.value && ib.value) {
    if (ia.from !== ib.from || ia.to !== ib.to) return false;
    const x = ia.value.spec as { class?: string; widget?: WidgetType };
    const y = ib.value.spec as { class?: string; widget?: WidgetType };
    if (x.class !== y.class) return false;
    if (x.widget || y.widget) {
      if (!x.widget || !y.widget || !x.widget.eq(y.widget)) return false;
    }
    ia.next();
    ib.next();
  }
  return !ia.value && !ib.value;
}

/**
 * A binder that also runs presence on the bound session: `inner.bind(host)` first, then presence on the same host
 * and the same incoming queue. The session ends presence with `detach()`. `onPresence` receives the presence so
 * the session runtime can feed it incoming awareness frames.
 */
export function withPresence(
  inner: CollabBinder,
  options: Omit<PresenceOptions, "host" | "session"> & { onPresence(presence: Presence): void },
): CollabBinder {
  return {
    bind(host) {
      const session = inner.bind(host);
      const presence = createPresence({
        doc: options.doc,
        self: options.self,
        send: options.send,
        ...(options.throttle ? { throttle: options.throttle } : {}),
        host,
        session,
      });
      options.onPresence(presence);
      return {
        receive: (u) => session.receive(u),
        defer: (fn) => session.defer(fn),
        pending: () => session.pending(),
        setAccess: (a) => session.setAccess(a),
        setPrefix: (p) => session.setPrefix(p),
        undo: () => session.undo(),
        redo: () => session.redo(),
        canUndo: () => session.canUndo(),
        canRedo: () => session.canRedo(),
        detach: () => {
          presence.destroy();
          session.detach();
        },
      };
    },
  };
}

/** The remote carets and selections currently in an editor state (empty before presence was added to it). */
export function remoteDecorations(state: EditorState): DecorationSet {
  return state.field(remoteField, false) ?? Decoration.none;
}
