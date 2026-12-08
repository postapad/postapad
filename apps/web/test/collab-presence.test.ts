// Presence: author colour slots, the author tokens, and remote carets/selections over a memory link
// (a peer awareness on the hub's document, the editor's presence on a guest replica). The editor is the state-only
// fake: decorations live in its EditorState; the composition rule is checked with the same queue the binding uses.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { ORIGIN, bodyOf, createLineageDoc, newNoteDoc } from "@postapad/sync";
import { describe, expect, it } from "vitest";
import { documentFor } from "../src/editor/doc-text";
import {
  AUTHOR_COUNT,
  authorColorId,
  authorSlot,
  freeAuthorSlot,
  parseAuthorColor,
} from "../src/editor/collab/authors";
import { ImeQueue } from "../src/editor/collab/ime-queue";
import { createPresence, remoteDecorations } from "../src/editor/collab/presence";
import type { CollabHost } from "../src/editor/collab/types";
import { chipsOf } from "../src/editor/collab/participants";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const join = (...p: string[]) => resolve(...p);

describe("author slots", () => {
  it("are stable, in range and spread over the palette", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++) {
      const s = authorSlot(`device-${i}`);
      expect(s).toBeGreaterThanOrEqual(1);
      expect(s).toBeLessThanOrEqual(AUTHOR_COUNT);
      expect(authorSlot(`device-${i}`)).toBe(s);
      seen.add(s);
    }
    expect(seen.size).toBe(AUTHOR_COUNT);
  });

  it("take the next free slot on a collision, and keep the default when all are taken", () => {
    const d = "dev-a";
    const first = authorSlot(d);
    expect(freeAuthorSlot(d, new Set())).toBe(first);
    expect(freeAuthorSlot(d, new Set([first]))).toBe((first % AUTHOR_COUNT) + 1);
    const all = new Set(Array.from({ length: AUTHOR_COUNT }, (_, i) => i + 1));
    expect(freeAuthorSlot(d, all)).toBe(first);
  });

  it("accept only slot names from a peer, never CSS", () => {
    expect(parseAuthorColor(authorColorId(3))).toBe(3);
    for (const bad of [
      "red",
      "author-0",
      `author-${AUTHOR_COUNT + 1}`,
      "author-3;x",
      "#fff",
      3,
      null,
    ])
      expect(parseAuthorColor(bad)).toBeNull();
  });
});

describe("author tokens", () => {
  const css = readFileSync(join(root, "apps/web/src/styles/tokens-author.css"), "utf8");
  const blocks = css.split(/\n(?=:root|@media)/).filter((b) => b.includes("--author-1:"));

  it("define every slot with colour, text and tint in each of the six theme blocks", () => {
    expect(blocks).toHaveLength(6);
    for (const b of blocks)
      for (let n = 1; n <= AUTHOR_COUNT; n++)
        for (const suffix of ["", "-fg", "-soft"]) expect(b).toContain(`--author-${n}${suffix}:`);
    expect(css).not.toContain(`--author-${AUTHOR_COUNT + 1}:`);
  });

  it("keep the two dark blocks and the two high-contrast dark blocks identical", () => {
    const decl = (b: string) => b.match(/--author-[\w-]+: [^;]+;/g)?.join("\n");
    expect(decl(blocks[3]!)).toBe(decl(blocks[2]!));
    expect(decl(blocks[5]!)).toBe(decl(blocks[4]!));
  });
});

class Host implements CollabHost {
  st: EditorState;
  composing = false;
  readonly ime = new ImeQueue(() => this.composing);
  private readonly laterQ: (() => void)[] = [];
  constructor(text: string) {
    this.st = EditorState.create({
      doc: documentFor(text).doc,
      extensions: [documentFor(text).extension],
    });
  }
  state = () => this.st;
  dispatch(spec: TransactionSpec) {
    this.st = this.st.update(spec).state;
  }
  bodyStart = () => 0;
  replacePrefix() {
    /* not used */
  }
  isComposing = () => this.composing;
  holdsRemote = () => this.composing;
  connect() {
    return () => undefined;
  }
  later(fn: () => void) {
    this.laterQ.push(fn);
  }
  flushInput() {
    /* not used */
  }
  setSessionUndo() {
    /* not used */
  }
  setPolicyReadOnly() {
    /* not used */
  }
  settle() {
    while (this.laterQ.length) this.laterQ.shift()!();
  }
  endComposition() {
    this.composing = false;
    this.ime.drain();
    this.settle();
  }
}

function setup(text = "hello world", o: { ticks?: (() => void)[] } = {}) {
  const hub = createLineageDoc(
    text,
    { noteId: "n1", lineage: "01JF00000000000000000000A1", epoch: 1 },
    1,
  );
  const guest = newNoteDoc(2);
  Y.applyUpdate(guest, Y.encodeStateAsUpdate(hub), ORIGIN.remote);
  const host = new Host(text);
  const peer = new Awareness(hub);
  const sent: Uint8Array[] = [];
  const presence = createPresence({
    doc: guest,
    host,
    session: { defer: (fn) => host.ime.run(fn) },
    self: { deviceId: "dev-me", name: "Me" },
    send: (u) => {
      sent.push(u);
      applyAwarenessUpdate(peer, u, "remote");
    },
    // The send interval ends with the editor's queued work, unless the test runs the ticks itself.
    throttle: (fn) => {
      if (o.ticks) o.ticks.push(fn);
      else host.later(fn);
    },
  });
  peer.on("update", (_: unknown, origin: unknown) => {
    if (origin === "local") presence.receive(encodeAwarenessUpdate(peer, [hub.clientID]));
  });
  const body = bodyOf(hub);
  const rel = (i: number): unknown =>
    Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(body, i));
  const peerState = (patch: Record<string, unknown>) =>
    peer.setLocalState({
      user: { deviceId: "dev-peer", name: "Peer", color: "author-2" },
      cursor: null,
      typing: false,
      ...(peer.getLocalState() as object | null),
      ...patch,
    });
  const marks = () => {
    const out: { from: number; to: number; cls: string; widget: boolean }[] = [];
    const it = remoteDecorations(host.st).iter();
    while (it.value) {
      const spec = it.value.spec as { class?: string; widget?: { slot: number } };
      out.push({
        from: it.from,
        to: it.to,
        cls: spec.class ?? `author-${spec.widget?.slot}`,
        widget: Boolean(spec.widget),
      });
      it.next();
    }
    return out;
  };
  return { hub, guest, host, peer, presence, sent, rel, peerState, marks };
}

describe("remote presence", () => {
  it("shows the peer's caret and selection, and lists the participants", () => {
    const t = setup();
    t.peerState({ cursor: { anchor: t.rel(6), head: t.rel(11) } });
    t.host.settle();
    const m = t.marks();
    expect(m.filter((x) => x.widget).map((x) => x.from)).toEqual([11]);
    expect(m.find((x) => !x.widget)).toMatchObject({ from: 6, to: 11 });
    expect(m[0]!.cls).toContain("author-2");
    expect(t.presence.participants().map((p) => [p.name, p.self, p.slot])).toEqual([
      ["Me", true, expect.any(Number)],
      ["Peer", false, 2],
    ]);
  });

  it("gives this participant a slot that differs from the peer's", () => {
    const t = setup();
    const me = t.presence.participants().find((p) => p.self)!;
    expect(me.slot).not.toBe(2);
  });

  it("hides a peer while it composes and shows it again afterwards", () => {
    const t = setup();
    t.peerState({ cursor: { anchor: t.rel(5), head: t.rel(5) }, typing: true });
    t.host.settle();
    expect(t.marks()).toEqual([]);
    expect(t.presence.participants().find((p) => !p.self)?.typing).toBe(true);
    t.peerState({ typing: false });
    t.host.settle();
    expect(t.marks().map((x) => x.from)).toEqual([5]);
  });

  it("follows the text: a caret moves with an insert before it", () => {
    const t = setup();
    t.peerState({ cursor: { anchor: t.rel(5), head: t.rel(5) } });
    t.host.settle();
    bodyOf(t.guest).insert(0, "ab");
    t.host.dispatch({ changes: { from: 0, insert: "ab" } });
    t.presence.editorChanged();
    t.host.settle();
    expect(t.marks().map((x) => x.from)).toEqual([7]);
  });

  it("changes nothing in the editor while the local user composes, and catches up after", () => {
    const t = setup();
    t.peerState({ cursor: { anchor: t.rel(5), head: t.rel(5) } });
    t.host.settle();
    const before = remoteDecorations(t.host.st);
    t.host.composing = true;
    t.host.dispatch({ selection: EditorSelection.cursor(2) });
    t.presence.editorChanged();
    t.host.settle();
    t.peerState({ cursor: { anchor: t.rel(1), head: t.rel(8) } });
    t.host.settle();
    expect(remoteDecorations(t.host.st)).toBe(before);
    expect(t.host.ime.size).toBeGreaterThan(0);
    t.host.endComposition();
    expect(t.marks().map((x) => [x.from, x.to])).toEqual([
      [1, 8],
      [8, 8],
    ]);
  });

  it("tells the others it is typing while composing, and where its caret is", () => {
    const t = setup();
    t.host.composing = true;
    t.host.dispatch({ selection: EditorSelection.cursor(4) });
    t.presence.editorChanged();
    t.host.settle();
    const seen = t.peer.getStates().get(t.guest.clientID) as {
      typing: boolean;
      cursor: { head: unknown };
    };
    expect(seen.typing).toBe(true);
    const abs = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(seen.cursor.head),
      t.hub,
    );
    expect(abs?.index).toBe(4);
    t.host.endComposition();
    expect((t.peer.getStates().get(t.guest.clientID) as { typing: boolean }).typing).toBe(false);
  });

  it("ignores a peer's colour that is not a slot name and a cursor that is junk", () => {
    const t = setup();
    t.peerState({
      user: { deviceId: "dev-peer", name: "Peer", color: "red;x" },
      cursor: { anchor: 1, head: "x" },
    });
    t.host.settle();
    expect(t.marks()).toEqual([]);
    expect(t.presence.participants().find((p) => !p.self)?.slot).toBe(authorSlot("dev-peer"));
  });

  it("sends at most one state per interval, and the latest one when it ends", () => {
    const ticks: (() => void)[] = [];
    const t = setup("hello world", { ticks });
    expect(t.sent).toHaveLength(1);
    for (let i = 1; i <= 10; i++) {
      t.host.dispatch({ selection: EditorSelection.cursor(i) });
      t.presence.editorChanged();
      t.host.settle();
    }
    expect(t.sent).toHaveLength(1);
    ticks.shift()!();
    expect(t.sent).toHaveLength(2);
    const seen = t.peer.getStates().get(t.guest.clientID) as { cursor: { head: unknown } };
    const head = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(seen.cursor.head),
      t.hub,
    );
    expect(head?.index).toBe(10);
    // Nothing changed in the next interval: nothing more is sent.
    ticks.shift()!();
    expect(ticks).toHaveLength(0);
    expect(t.sent).toHaveLength(2);
  });

  it("sends the leave at once, even within an interval", () => {
    const ticks: (() => void)[] = [];
    const t = setup("hello world", { ticks });
    t.host.dispatch({ selection: EditorSelection.cursor(3) });
    t.presence.editorChanged();
    t.host.settle();
    t.presence.destroy();
    expect(t.peer.getStates().has(t.guest.clientID)).toBe(false);
    for (const fn of ticks.splice(0)) fn();
    expect(t.peer.getStates().has(t.guest.clientID)).toBe(false);
  });

  it("sends a leave on destroy and removes the decorations", () => {
    const t = setup();
    t.peerState({ cursor: { anchor: t.rel(3), head: t.rel(3) } });
    t.host.settle();
    t.presence.destroy();
    t.host.settle();
    expect(t.marks()).toEqual([]);
    expect(t.peer.getStates().has(t.guest.clientID)).toBe(false);
  });

  it("shows one chip per device, this participant first", () => {
    const mk = (clientId: number, deviceId: string, self = false, typing = false) => ({
      clientId,
      deviceId,
      name: deviceId,
      slot: 1,
      typing,
      self,
    });
    const chips = chipsOf([mk(5, "b"), mk(9, "a", true), mk(6, "b", false, true)]);
    expect(chips.map((c) => [c.deviceId, c.self, c.typing])).toEqual([
      ["a", true, false],
      ["b", false, true],
    ]);
  });
});
