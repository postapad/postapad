// Live-session editor binding over a memory link: a hub document plus guest editors (EditorState with the editor's
// document model, prefix lock and, for the full-mode cases, full mode's edit rules), each with its own Y.Doc.
// The invariant is checked after every step: the editor shows exactly editorPrefix(prefix) + body of its replica.
// At quiescence every replica, the hub and every editor hold the same bytes, and every update a guest sent passed
// the hub's checks (no split CR LF or surrogate pair, plain text, frontmatter per key).
import * as Y from "yjs";
import {
  EditorSelection,
  EditorState,
  Transaction,
  type Extension,
  type TransactionSpec,
} from "@codemirror/state";
import { updateMetadata } from "@postapad/core";
import {
  ORIGIN,
  bodyString,
  checkGuestUpdate,
  countBrokenChars,
  createLineageDoc,
  editorPrefix,
  materialize,
  materializedPrefix,
  newNoteDoc,
  splitPrefix,
} from "@postapad/sync";
import { describe, expect, it } from "vitest";
import { docText, documentFor, replaceExact, toLineView } from "../src/editor/doc-text";
import { lockFilter, prefixReplace } from "../src/editor/prefix-lock";
import { WYSIWYG_CORPUS, toCrlf } from "../src/editor/full/corpus";
import { labelsExtension, markdownLanguage, type PreviewCtx } from "../src/editor/cm-extensions";
import { fullModeExtensions, fullModeField } from "../src/editor/full/full-extension";
import { deleteKeySpec, fullEditRules, typedSpec } from "../src/editor/full/edit-rules-extension";
import { collabBinder } from "../src/editor/collab/binding";
import type { CollabHost, CollabListener, CollabSession } from "../src/editor/collab/types";
import type { UndoHandler } from "../src/editor/collab/undo";

const SEEDS = Number(process.env.PP_SEEDS ?? 500);
const ID = "01JF0000000000000000000001";
const INFO = { noteId: ID, lineage: "01JF00000000000000000000A1", epoch: 1 };

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The CodeMirror editor as the binding sees it, on EditorState alone (what CmEditor does, without a view). */
class FakeEditor implements CollabHost {
  st: EditorState;
  lockTo: number;
  composing = false;
  policy = false;
  undoHandler: UndoHandler | null = null;
  private listener: CollabListener | null = null;
  private readonly laterQ: (() => void)[] = [];

  constructor(text: string, prefix: string, extra: Extension[] = []) {
    const { doc, extension } = documentFor(text);
    this.lockTo = toLineView(prefix).length;
    this.st = EditorState.create({
      doc,
      extensions: [
        extension,
        EditorState.transactionFilter.of((tr) => lockFilter(tr, this.lockTo)),
        ...extra,
      ],
    });
  }

  state(): EditorState {
    return this.st;
  }
  dispatch(spec: TransactionSpec): void {
    const tr = this.st.update(spec);
    this.st = tr.state;
    this.listener?.transactions([tr]);
  }
  bodyStart(): number {
    return this.lockTo;
  }
  replacePrefix(prefix: string): void {
    const ex = replaceExact(0, this.lockTo, prefix);
    this.dispatch({
      changes: ex.changes,
      effects: ex.effects,
      annotations: [Transaction.addToHistory.of(false), prefixReplace.of(true)],
    });
    this.lockTo = toLineView(prefix).length;
  }
  isComposing(): boolean {
    return this.composing;
  }
  holdsRemote(): boolean {
    return this.composing;
  }
  connect(listener: CollabListener): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }
  later(fn: () => void): void {
    this.laterQ.push(fn);
  }
  flushInput(): void {
    this.dispatch({});
  }
  setSessionUndo(handler: UndoHandler | null): void {
    this.undoHandler = handler;
  }
  setPolicyReadOnly(ro: boolean): void {
    this.policy = ro;
  }

  /** Runs what the binding queued for "after the update" (the browser's microtasks). */
  settle(): void {
    while (this.laterQ.length) this.laterQ.shift()!();
  }
  /** compositionend, after the editor read the committed text. */
  endComposition(): void {
    this.composing = false;
    this.listener?.compositionEnd();
    this.settle();
  }
  get text(): string {
    return docText(this.st);
  }
  /** A position in the body that is not inside a surrogate pair. */
  safe(pos: number): number {
    const p = Math.max(this.lockTo, Math.min(pos, this.st.doc.length));
    const c = this.st.doc.sliceString(Math.max(0, p - 1), p).charCodeAt(0);
    return p > this.lockTo && c >= 0xd800 && c <= 0xdbff ? p - 1 : p;
  }
}

interface Peer {
  ed: FakeEditor;
  doc: Y.Doc;
  s: CollabSession;
  inbox: Uint8Array[];
  composing: { from: number; len: number } | null;
  readOnly: boolean;
}

/** A hub (no editor) plus guest editors over a memory link; the hub checks and forwards every guest update. */
class Net {
  readonly hub: Y.Doc;
  readonly peers: Peer[] = [];
  private readonly out: [number, Uint8Array][] = [];
  refused = 0;

  constructor(file: string, n: number, clientBase: number, extra: () => Extension[] = () => []) {
    this.hub = createLineageDoc(file, INFO, 1);
    for (let k = 0; k < n; k++) {
      const doc = newNoteDoc(clientBase + k);
      // Guests start empty and sync from the hub (they never insert the text themselves).
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.hub), ORIGIN.remote);
      doc.on("update", (u: Uint8Array, origin: unknown) => {
        if (origin !== ORIGIN.remote) this.out.push([k, u]);
      });
      // Editors that showed something else before: attaching shows exactly the document.
      const ed = new FakeEditor(k % 2 ? "" : "stale\r\ntext", "", extra());
      const s = collabBinder(doc).bind(ed);
      ed.settle();
      this.peers.push({ ed, doc, s, inbox: [], composing: null, readOnly: false });
    }
    this.route();
  }

  /** The hub applies what guests sent (after its checks) and forwards the same bytes to the others. */
  route(): void {
    while (this.out.length) {
      const [k, u] = this.out.shift()!;
      const check = checkGuestUpdate(this.hub, u);
      if (!check.ok) {
        this.refused++;
        throw new Error(`hub refused an update: ${check.reason}`);
      }
      Y.applyUpdate(this.hub, u, ORIGIN.remote);
      this.peers.forEach((p, j) => {
        if (j !== k) p.inbox.push(u);
      });
    }
  }

  check(p: Peer): void {
    const prefix = editorPrefix(materializedPrefix(p.doc));
    expect(p.ed.text).toBe(prefix + bodyString(p.doc));
    expect(p.ed.lockTo).toBe(toLineView(prefix).length);
  }

  checkAll(): void {
    for (const p of this.peers) this.check(p);
  }

  /** Everything delivered, every composition ended: all bytes equal. */
  quiesce(): void {
    for (const p of this.peers) {
      if (p.composing) {
        p.composing = null;
        p.ed.endComposition();
      }
      p.s.setAccess("edit");
      p.readOnly = false;
    }
    this.route();
    for (const p of this.peers) {
      for (const u of p.inbox.splice(0)) p.s.receive(u);
      p.s.receive(Y.encodeStateAsUpdate(this.hub, Y.encodeStateVector(p.doc)));
      p.ed.settle();
    }
    this.route();
    for (const p of this.peers) {
      for (const u of p.inbox.splice(0)) p.s.receive(u);
      p.ed.settle();
    }
    const want = materialize(this.hub);
    for (const p of this.peers) {
      expect(p.s.pending()).toBe(0);
      expect(materialize(p.doc)).toBe(want);
      this.check(p);
    }
    expect(countBrokenChars(bodyString(this.hub))).toEqual({ lone: 0, replacement: 0 });
  }
}

const TYPED = ["a", "bc", "한", "글자", "😀", " - ", "**", "|", "\\*", "\u{1F469}\u200D\u{1F4BB}"];
const PASTED = ["x\r\ny", "\r\n", "가\r나\n다", "\n\n", "| a | b |\r\n| - | - |\r\n", "😀\r\n"];
const JAMO = [
  ["ㅎ", "하", "한"],
  ["ㄱ", "그", "글"],
  ["ㅈ", "자"],
];
const FM_LF = `---\nid: ${ID}\ntitle: 노트\n---\n`;

function fileFor(seed: number): string {
  const c = WYSIWYG_CORPUS[seed % WYSIWYG_CORPUS.length]!;
  const body = seed % 2 ? toCrlf(c.text) : c.text.replace(/\n/, "\r"); // CRLF note, or LF note with a lone CR
  switch (seed % 5) {
    case 0:
      return body;
    case 1:
      return (seed % 2 ? toCrlf(FM_LF) : FM_LF) + body;
    case 2:
      return `\uFEFF${body}`;
    case 3:
      return FM_LF + body; // LF frontmatter over a CRLF or lone-CR body
    default:
      return toCrlf(FM_LF).slice(0, -2); // closing --- without a line break, empty body
  }
}

describe("collab binding: fuzz over a memory link", () => {
  it(`keeps every editor byte-exact over ${SEEDS} seeds`, () => {
    let compositions = 0;
    let undos = 0;
    let prefixes = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
      const net = new Net(fileFor(seed), 3, seed * 10 + 2);
      net.checkAll();
      for (let step = 0; step < 40; step++) {
        const p = pick(net.peers);
        const ed = p.ed;
        const len = ed.st.doc.length;
        const at = () => ed.safe(ed.lockTo + Math.floor(r() * (len - ed.lockTo + 1)));
        const x = r();
        if (p.composing) {
          if (x < 0.5) {
            const forms = pick(JAMO);
            const f = forms[forms.length - 1]!;
            const c = p.composing;
            ed.dispatch({
              changes: { from: c.from, to: c.from + c.len, insert: f },
              userEvent: "input.type.compose",
            });
            c.len = f.length;
          } else if (x < 0.75) {
            // updates arrive mid-composition: held back, the editor and the replica untouched
            const before = ed.text;
            const waiting = p.s.pending();
            const batch = p.inbox.splice(0, Math.ceil(r() * p.inbox.length));
            for (const u of batch) p.s.receive(u);
            // Held updates are merged into the newest waiting item, so the count is not one per update.
            expect(p.s.pending() >= waiting).toBe(true);
            expect(p.s.pending() <= waiting + batch.length).toBe(true);
            if (waiting + batch.length > 0) expect(p.s.pending() > 0).toBe(true);
            expect(ed.text).toBe(before);
          } else {
            p.composing = null;
            ed.endComposition(); // drains what was held back, in order
            compositions++;
          }
        } else if (p.readOnly && x < 0.83) {
          // a read-only participant does not edit
        } else if (x < 0.08) {
          const from = at();
          ed.composing = true;
          p.composing = { from, len: 1 };
          ed.dispatch({
            changes: { from, insert: pick(JAMO)[0]! },
            userEvent: "input.type.compose",
          });
        } else if (x < 0.35) {
          const from = at();
          const t = pick(TYPED);
          ed.dispatch({
            changes: { from, insert: t },
            selection: EditorSelection.cursor(from + t.length),
            userEvent: "input.type",
          });
        } else if (x < 0.42) {
          ed.dispatch({ changes: { from: at(), insert: "\n" }, userEvent: "input" });
        } else if (x < 0.52) {
          const from = at();
          const ex = replaceExact(from, from, pick(PASTED));
          ed.dispatch({ changes: ex.changes, effects: ex.effects, userEvent: "input.paste" });
        } else if (x < 0.7 && len > ed.lockTo) {
          const from = at();
          const to = ed.safe(Math.min(len, from + 1 + Math.floor(r() * 6)));
          if (to > from) ed.dispatch({ changes: { from, to }, userEvent: "delete.backward" });
        } else if (x < 0.76) {
          if (p.s.undo()) undos++;
        } else if (x < 0.79) {
          p.s.redo();
        } else if (x < 0.83) {
          let next: string | null = null;
          try {
            next = updateMetadata(materialize(p.doc), { topics: [`t${String(step)}`] });
          } catch {
            next = null;
          }
          if (next !== null) {
            if (p.s.setPrefix(splitPrefix(next).prefix)) prefixes++;
          }
        } else if (x < 0.85) {
          p.readOnly = !p.readOnly;
          p.s.setAccess(p.readOnly ? "read" : "edit");
          expect(ed.policy).toBe(p.readOnly);
        } else {
          // deliver a random part of the inbox, sometimes reversed (Yjs keeps pending structs)
          const n = Math.floor(r() * (p.inbox.length + 1));
          const batch = p.inbox.splice(0, n);
          if (r() < 0.3) batch.reverse();
          for (const u of batch) p.s.receive(u);
        }
        ed.settle();
        net.route();
        net.checkAll();
      }
      net.quiesce();
    }
    expect(compositions).toBeGreaterThan(0);
    expect(undos).toBeGreaterThan(0);
    expect(prefixes).toBeGreaterThan(0);
    // 500 seeds take several seconds alone and more under a full parallel run.
  }, 120_000);
});

describe("collab binding: full mode in a session", () => {
  it("replays the full-mode corpus with both editors typing through the edit rules", () => {
    for (const [i, c] of WYSIWYG_CORPUS.entries()) {
      const r = rng(1000 + i);
      const fields: ReturnType<typeof fullModeField>[] = [];
      // One full-mode setup per editor (its own composition flag and full-mode field), as CmEditor builds it.
      const net = new Net(c.text, 2, 50 + i * 2, () => {
        const ctx: PreviewCtx = { composing: false };
        const field = fullModeField(ctx);
        fields.push(field);
        return [
          markdownLanguage,
          labelsExtension([]),
          fullModeExtensions(field),
          fullEditRules(ctx, field),
        ];
      });
      for (let step = 0; step < 24; step++) {
        const k = Math.floor(r() * 2);
        const p = net.peers[k]!;
        const ed = p.ed;
        const field = fields[k]!;
        const pos = ed.safe(Math.floor(r() * (ed.st.doc.length + 1)));
        ed.dispatch({ selection: EditorSelection.cursor(pos) });
        const head = ed.st.selection.main.head;
        const x = r();
        if (x < 0.45) {
          const t = ["a", "*", "한", "`", "~", "|", "\\", " "][Math.floor(r() * 8)]!;
          ed.dispatch(
            typedSpec(ed.st, head, head, t) ?? {
              changes: { from: head, insert: t },
              selection: EditorSelection.cursor(head + t.length),
              userEvent: "input.type",
            },
          );
        } else if (x < 0.7) {
          const forward = r() < 0.5;
          const spec = deleteKeySpec(ed.st, forward, field);
          if (spec) ed.dispatch(spec);
          else if (forward ? head < ed.st.doc.length : head > ed.lockTo)
            ed.dispatch({
              changes: forward
                ? { from: head, to: ed.safe(head + 1) }
                : { from: ed.safe(head - 1), to: head },
              userEvent: forward ? "delete.forward" : "delete.backward",
            });
        } else if (x < 0.8) {
          ed.dispatch({ changes: { from: head, insert: "\n" }, userEvent: "input" });
        } else {
          for (const u of p.inbox.splice(0, Math.ceil(r() * p.inbox.length))) p.s.receive(u);
        }
        ed.settle();
        net.route();
        net.checkAll();
      }
      net.quiesce();
    }
  }, 20000);
});

describe("collab binding: behaviour", () => {
  const FILE = `---\r\nid: ${ID}\r\ntitle: 제목\r\n---\r\n첫 줄\r\n둘째 줄\r\n셋째 줄\r\n`;
  const bodyStart = (p: Peer) => p.ed.lockTo;
  /** Editor position of `needle` in peer's editor (line view). */
  const posOf = (p: Peer, needle: string) => p.ed.st.doc.toString().indexOf(needle);

  it("holds remote edits during a composition and applies them, in order, after it", () => {
    const net = new Net(FILE, 2, 10);
    const [a, b] = net.peers as [Peer, Peer];
    // A composes inside line 2 (between 둘 and 째); B inserts before that line, on it before A's caret, and after it.
    const at = posOf(a, "둘째") + 1;
    a.ed.composing = true;
    a.ed.dispatch({ changes: { from: at, insert: "ㅎ" }, userEvent: "input.type.compose" });
    net.route();
    const bTypes = (needle: string, t: string) => {
      for (const u of b.inbox.splice(0)) b.s.receive(u); // B sees A's composition steps live
      const from = posOf(b, needle);
      b.ed.dispatch({ changes: { from, insert: t }, userEvent: "input.type" });
      net.route();
      for (const u of a.inbox.splice(0)) a.s.receive(u);
    };
    bTypes("첫 줄", "[앞]");
    a.ed.dispatch({
      changes: { from: at, to: at + 1, insert: "하" },
      userEvent: "input.type.compose",
    });
    net.route();
    bTypes("둘", "[안]");
    a.ed.dispatch({
      changes: { from: at, to: at + 1, insert: "한" },
      userEvent: "input.type.compose",
    });
    net.route();
    bTypes("셋째", "[뒤]");
    // Nothing from B reached A's editor (or A's document) while composing; A's own steps went out live.
    // B's three updates wait as one merged item.
    expect(a.s.pending()).toBe(1);
    expect(a.ed.text).not.toContain("[");
    expect(bodyString(b.doc)).toContain("[안]둘한째");
    net.check(a);
    a.ed.endComposition();
    expect(a.s.pending()).toBe(0);
    net.check(a);
    net.quiesce();
    const text = materialize(a.doc);
    expect(text).toBe(materialize(net.hub));
    for (const s of ["[앞]", "[안]", "[뒤]", "한"]) expect(text.split(s).length - 1).toBe(1);
    expect(text).toContain("\r\n[앞]첫 줄\r\n[안]둘한째 줄\r\n[뒤]셋째 줄\r\n");
  });

  it("undo reverts only this participant's changes, and redo brings them back", () => {
    const net = new Net(FILE, 2, 20);
    const [a, b] = net.peers as [Peer, Peer];
    const end1 = posOf(a, "첫 줄") + 3;
    a.ed.dispatch({ selection: EditorSelection.cursor(end1) });
    for (const [i, ch] of ["a", "b", "c"].entries())
      a.ed.dispatch({
        changes: { from: end1 + i, insert: ch },
        selection: EditorSelection.cursor(end1 + i + 1),
        userEvent: "input.type",
      });
    net.route();
    const end3 = posOf(b, "셋째 줄") + 4;
    b.ed.dispatch({ changes: { from: end3, insert: "XYZ" }, userEvent: "input.type" });
    net.route();
    for (const u of a.inbox.splice(0)) a.s.receive(u);
    expect(a.s.undo()).toBe(true); // one step: the typing run
    net.check(a);
    expect(bodyString(a.doc)).toContain("셋째 줄XYZ");
    expect(bodyString(a.doc)).not.toContain("abc");
    expect(a.ed.st.selection.main.head).toBe(end1); // caret back where the step began
    expect(a.s.redo()).toBe(true);
    expect(bodyString(a.doc)).toContain("첫 줄abc");
    net.quiesce();
  });

  it("typing, Enter, typing after Enter and a paste are four undo steps", () => {
    const net = new Net(FILE, 1, 30);
    const [a] = net.peers as [Peer];
    const s = bodyStart(a);
    a.ed.dispatch({ changes: { from: s, insert: "x" }, userEvent: "input.type" });
    a.ed.dispatch({ changes: { from: s + 1, insert: "\n" }, userEvent: "input" });
    a.ed.dispatch({ changes: { from: s + 2, insert: "y" }, userEvent: "input.type" });
    const ex = replaceExact(s, s, "P\r\n");
    a.ed.dispatch({ changes: ex.changes, effects: ex.effects, userEvent: "input.paste" });
    const before = [materialize(a.doc)];
    for (let i = 0; i < 4; i++) {
      expect(a.s.undo()).toBe(true);
      before.push(materialize(a.doc));
      net.check(a);
    }
    expect(a.s.undo()).toBe(false);
    expect(before[4]).toBe(FILE);
    expect(new Set(before).size).toBe(5);
  });

  it("read-only policy keeps remote edits flowing", () => {
    const net = new Net(FILE, 2, 40);
    const [a, b] = net.peers as [Peer, Peer];
    a.s.setAccess("read");
    expect(a.ed.policy).toBe(true);
    b.ed.dispatch({ changes: { from: bodyStart(b), insert: "B: " }, userEvent: "input.type" });
    net.route();
    for (const u of a.inbox.splice(0)) a.s.receive(u);
    expect(bodyString(a.doc).startsWith("B: ")).toBe(true);
    net.check(a);
    a.s.setAccess("edit");
    expect(a.ed.policy).toBe(false);
  });

  it("a metadata action on one side replaces the other's prefix in place; undo restores it", () => {
    const net = new Net(FILE, 2, 50);
    const [a, b] = net.peers as [Peer, Peer];
    const caret = posOf(a, "둘째") + 1;
    a.ed.dispatch({ selection: EditorSelection.cursor(caret) });
    const next = updateMetadata(materialize(b.doc), { title: "새 제목", topics: ["x"] });
    expect(b.s.setPrefix(splitPrefix(next).prefix)).toBe(true);
    net.route();
    for (const u of a.inbox.splice(0)) a.s.receive(u);
    expect(materialize(a.doc)).toBe(next);
    net.check(a);
    expect(
      a.ed.st.doc
        .toString()
        .slice(a.ed.st.selection.main.head - 1, a.ed.st.selection.main.head + 1),
    ).toBe("둘째");
    expect(b.s.undo()).toBe(true);
    net.route();
    for (const u of a.inbox.splice(0)) a.s.receive(u);
    expect(materialize(a.doc)).toBe(FILE);
    net.check(a);
  });

  it("a prefix replaced from outside the binding becomes frontmatter changes, or is put back", () => {
    const net = new Net(FILE, 1, 60);
    const [a] = net.peers as [Peer];
    const next = updateMetadata(materialize(a.doc), { color: "blue" });
    a.ed.replacePrefix(editorPrefix(splitPrefix(next).prefix)); // what the note binding does for stored metadata
    a.ed.settle();
    expect(materialize(a.doc)).toBe(next);
    net.check(a);
    // Reordered keys cannot be expressed per key: the editor goes back to the document's prefix.
    a.ed.replacePrefix(`---\r\ntitle: 제목\r\nid: ${ID}\r\ncolor: blue\r\n---\r\n`);
    a.ed.settle();
    expect(materialize(a.doc)).toBe(next);
    net.check(a);
  });

  it("an insert that lands between CR and LF shows as its own line, bytes exact", () => {
    const net = new Net("a\r\nb\r\n", 1, 70);
    const [a] = net.peers as [Peer];
    // Another replica (not an editor) inserts inside the CRLF; the hub would refuse nothing here (not a split pair).
    const other = newNoteDoc(99);
    Y.applyUpdate(other, Y.encodeStateAsUpdate(net.hub), ORIGIN.remote);
    other.getText("body").insert(2, "X");
    a.s.receive(Y.encodeStateAsUpdate(other, Y.encodeStateVector(a.doc)));
    expect(bodyString(a.doc)).toBe("a\rX\nb\r\n");
    net.check(a);
    expect(a.ed.st.doc.lines).toBe(4);
  });

  it("a long composition keeps the queue at one item for updates and applies them once, exactly", () => {
    const net = new Net(FILE, 2, 81);
    const [a, b] = net.peers as [Peer, Peer];
    a.ed.composing = true;
    for (let i = 0; i < 40; i++) {
      b.ed.dispatch({
        changes: { from: bodyStart(b), insert: `${i % 10}` },
        userEvent: "input.type",
      });
      net.route();
      for (const u of a.inbox.splice(0)) a.s.receive(u);
    }
    expect(a.s.pending()).toBe(1);
    a.ed.endComposition();
    expect(a.s.pending()).toBe(0);
    net.quiesce();
    expect(materialize(a.doc)).toBe(materialize(net.hub));
    expect(bodyString(a.doc).slice(0, 40)).toBe(bodyString(b.doc).slice(0, 40));
  });

  it("detach hands waiting updates to the document and ends session undo", () => {
    const net = new Net(FILE, 2, 80);
    const [a, b] = net.peers as [Peer, Peer];
    a.ed.composing = true;
    b.ed.dispatch({ changes: { from: bodyStart(b), insert: "late " }, userEvent: "input.type" });
    net.route();
    for (const u of a.inbox.splice(0)) a.s.receive(u);
    expect(a.s.pending()).toBe(1);
    a.s.detach();
    expect(a.s.pending()).toBe(0);
    expect(bodyString(a.doc).startsWith("late ")).toBe(true);
    expect(a.ed.undoHandler).toBeNull();
    expect(a.ed.policy).toBe(false);
  });
});
