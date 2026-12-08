// End-to-end test hook, compiled in only when the build sets VITE_E2E=1 (EditorPane imports it behind that flag),
// and even then inert unless the page set `window.__postapadE2E = true` before the app loaded (the Playwright
// suite does this with an init script). `window.__postapadEditor` exposes the exact stored text, which the DOM
// cannot show (line-ending bytes).
import type { EditorAdapter } from "./adapter";
import { splitForEditor } from "./note-split";

interface E2EWindow {
  __postapadE2E?: boolean;
  __postapadEditor?: Pick<EditorAdapter, "getValue" | "setValue" | "getMode" | "getSelection"> & {
    setSelection(from: number, to?: number): void;
  };
  /**
   * A live session with an in-page peer over a memory link: the peer is the hub (it holds the note as the editor
   * showed it at start()), the editor is bound to a guest replica. Offsets are stored offsets in the body.
   */
  __postapadCollab?: {
    start(): Promise<void>;
    /** The peer inserts `text` at body offset `at` (sent to the editor at once; the editor may hold it back). */
    peerInsert(at: number, text: string): void;
    /** Body offset of `needle` in the peer's text (-1: none). */
    peerIndexOf(needle: string): number;
    peerBody(): string;
    /** Updates the editor holds back (a composition is active). */
    pending(): number;
    stop(): void;
    /** Presence: the peer is "Peer" (author colour 2); this editor's participant is "Me". Call after start(). */
    presenceStart(): Promise<void>;
    /** The peer puts its caret (or selection from..to) at body offsets. */
    peerSelect(from: number, to?: number): void;
    /** The peer starts or stops composing. */
    peerTyping(typing: boolean): void;
    /** What the peer sees of this editor's participant: name, caret body offsets (null: none) and typing. */
    peerSeesMe(): {
      name: string;
      anchor: number | null;
      head: number | null;
      typing: boolean;
    } | null;
    /** Participants as this editor's presence lists them. */
    participants(): { name: string; slot: number; typing: boolean; self: boolean }[];
  };
  /**
   * Session policy over the same live session: this editor is a guest of an in-page owner ("Peer", the hub's policy
   * side). Call after start(). Owners of the session are the peer; set `owner` to make this editor the owner.
   */
  __postapadPolicy?: {
    start(o?: {
      mode?: "co-edit" | "exclusive" | "view";
      editor?: "peer" | "me";
      owner?: boolean;
    }): Promise<void>;
    peerSetMode(mode: "co-edit" | "exclusive" | "view"): void;
    peerBlock(blocked: boolean): void;
    /** The peer (the editor in exclusive mode) is asked by me: it answers. */
    peerAnswer(accept: boolean): void;
    /** The peer asks me (I am the editor) to hand over. */
    peerAsk(): void;
    /** What the hub holds now: mode, blocked, editor device id. */
    hub(): { mode: string; blocked: boolean; editor: string | null };
    /** Messages the peer got from me that wait for its answer. */
    peerInbox(): number;
    stop(): void;
  };
}

function installCollabHook(w: E2EWindow, ed: EditorAdapter): void {
  let peer: { body: () => string; insert: (at: number, text: string) => void } | null = null;
  let session: {
    pending(): number;
    detach(): void;
    defer(fn: () => void): void;
    setAccess(access: "edit" | "read"): void;
  } | null = null;
  let stopPolicy: (() => void) | null = null;
  let presenceTools: {
    select(from: number, to?: number): void;
    typing(typing: boolean): void;
    seesMe(): { name: string; anchor: number | null; head: number | null; typing: boolean } | null;
    participants(): { name: string; slot: number; typing: boolean; self: boolean }[];
  } | null = null;
  const want = { presence: false };
  let teardown: (() => void) | null = null;
  w.__postapadCollab = {
    async start() {
      const [Y, sync, { collabBinder }] = await Promise.all([
        import("yjs"),
        import("@postapad/sync"),
        import("./collab/binding"),
      ]);
      const info = { noteId: "e2e", lineage: "01JF00000000000000000000E2", epoch: 1 };
      const hub = sync.createLineageDoc(ed.getValue(), info, 1);
      const guest = sync.newNoteDoc(2);
      Y.applyUpdate(guest, Y.encodeStateAsUpdate(hub), sync.ORIGIN.remote);
      const box: { me: import("./collab/presence").Presence | null } = { me: null };
      let peerAw: import("y-protocols/awareness").Awareness | null = null;
      const pres = want.presence ? await import("./collab/presence") : null;
      const aw = want.presence ? await import("y-protocols/awareness") : null;
      const binder =
        pres && aw
          ? pres.withPresence(collabBinder(guest), {
              doc: guest,
              self: { deviceId: "dev-me", name: "Me" },
              send: (u) => peerAw && aw.applyAwarenessUpdate(peerAw, u, "remote"),
              onPresence: (p) => {
                box.me = p;
              },
            })
          : collabBinder(guest);
      const s = ed.attachCollab(binder);
      guest.on("update", (u: Uint8Array, origin: unknown) => {
        if (origin !== sync.ORIGIN.remote) Y.applyUpdate(hub, u, sync.ORIGIN.remote);
      });
      hub.on("update", (u: Uint8Array, origin: unknown) => {
        if (origin !== sync.ORIGIN.remote) s.receive(u);
      });
      session = s;
      if (pres && aw && box.me) {
        const toPeer = new aw.Awareness(hub);
        peerAw = toPeer;
        const live = box.me;
        toPeer.on("update", (_: unknown, origin: unknown) => {
          if (origin === "local") live.receive(aw.encodeAwarenessUpdate(toPeer, [hub.clientID]));
        });
        const body = sync.bodyOf(hub);
        const peerState = (patch: Record<string, unknown>) =>
          toPeer.setLocalState({
            user: { deviceId: "dev-peer", name: "Peer", color: "author-2" },
            cursor: null,
            typing: false,
            ...toPeer.getLocalState(),
            ...patch,
          });
        peerState({});
        live.announce();
        const rel = (i: number): unknown =>
          Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(body, i));
        const idx = (r: unknown): number | null => {
          try {
            const abs = Y.createAbsolutePositionFromRelativePosition(
              Y.createRelativePositionFromJSON(r),
              hub,
            );
            return abs?.type === body ? abs.index : null;
          } catch {
            return null;
          }
        };
        presenceTools = {
          select: (from, to) => peerState({ cursor: { anchor: rel(from), head: rel(to ?? from) } }),
          typing: (typing) => peerState({ typing }),
          seesMe: () => {
            const st = toPeer.getStates().get(guest.clientID) as
              | {
                  user?: { name?: string };
                  cursor?: { anchor: unknown; head: unknown } | null;
                  typing?: boolean;
                }
              | undefined;
            if (!st?.user) return null;
            return {
              name: String(st.user.name),
              anchor: st.cursor ? idx(st.cursor.anchor) : null,
              head: st.cursor ? idx(st.cursor.head) : null,
              typing: st.typing === true,
            };
          },
          participants: () =>
            live.participants().map((p) => ({
              name: p.name,
              slot: p.slot,
              typing: p.typing,
              self: p.self,
            })),
        };
        teardown = () => {
          toPeer.destroy();
          presenceTools = null;
        };
      }
      peer = {
        body: () => sync.bodyString(hub),
        insert: (at, text) => sync.bodyOf(hub).insert(at, text),
      };
    },
    peerInsert: (at, text) => peer?.insert(at, text),
    peerIndexOf: (needle) => peer?.body().indexOf(needle) ?? -1,
    peerBody: () => peer?.body() ?? "",
    pending: () => session?.pending() ?? 0,
    async presenceStart() {
      want.presence = true;
      await w.__postapadCollab!.start();
    },
    peerSelect: (from, to) => presenceTools?.select(from, to),
    peerTyping: (typing) => presenceTools?.typing(typing),
    peerSeesMe: () => presenceTools?.seesMe() ?? null,
    participants: () => presenceTools?.participants() ?? [],
    stop: () => {
      stopPolicy?.();
      want.presence = false;
      session?.detach();
      teardown?.();
      teardown = null;
      session = null;
      peer = null;
    },
  };
  let memory: import("./../collab/policy-memory-hub").PolicyMemoryHub | null = null;
  w.__postapadPolicy = {
    async start(o) {
      const [{ PolicyClient, setActivePolicy }, { PolicyMemoryHub, PEER_DEVICE, GUEST_DEVICE }] =
        await Promise.all([
          import("../collab/policy-client"),
          import("../collab/policy-memory-hub"),
        ]);
      const s = session;
      if (!s) throw new Error("start the collab hook first");
      let n = 0;
      const client: InstanceType<typeof PolicyClient> = new PolicyClient({
        noteId: "e2e",
        owner: o?.owner === true,
        send: (m) => memory?.fromGuest(m),
        applyAccess: (a) => s.setAccess(a),
        isComposing: () => ed.isComposing(),
        afterComposition: (fn) => {
          let live = true;
          s.defer(() => live && fn());
          return () => {
            live = false;
          };
        },
        newRequestId: () => `req-${++n}`,
        nameOf: (id) => (id === PEER_DEVICE ? "Peer" : id === GUEST_DEVICE ? "Me" : null),
      });
      memory = new PolicyMemoryHub(
        "e2e",
        (m) => client.receive(m),
        o?.mode ?? "co-edit",
        o?.editor === "me" ? GUEST_DEVICE : PEER_DEVICE,
      );
      setActivePolicy(client);
      memory.announce();
      stopPolicy = () => {
        setActivePolicy(null);
        client.destroy();
        memory = null;
        stopPolicy = null;
      };
    },
    peerSetMode: (m) => memory?.peerSetMode(m),
    peerBlock: (b) => memory?.peerBlock(b),
    peerAnswer: (a) => memory?.peerAnswer(a),
    peerAsk: () => memory?.peerAsk(),
    hub: () => ({
      mode: memory?.mode ?? "",
      blocked: memory?.blocked ?? false,
      editor: memory?.editor ?? null,
    }),
    peerInbox: () => memory?.peerInbox.length ?? 0,
    stop: () => stopPolicy?.(),
  };
}

export function installTestHook(ed: EditorAdapter): void {
  const w = globalThis as E2EWindow;
  if (w.__postapadE2E !== true) return;
  // The editor shows the whole note, frontmatter included (locked). The tests work on the body: values and
  // offsets are relative to where the body starts.
  const prefix = () => splitForEditor(ed.getValue()).prefix;
  const base = () => splitForEditor(ed.getLineView()).prefix.length;
  w.__postapadEditor = {
    getValue: () => splitForEditor(ed.getValue()).body,
    setValue: (text) => {
      const p = prefix();
      ed.setValue(p + text);
      ed.setLockedPrefix(p);
    },
    getMode: () => ed.getMode(),
    getSelection: () => {
      const s = ed.getSelection();
      return { from: s.from - base(), to: s.to - base() };
    },
    setSelection: (from, to) => ed.setSelection(from + base(), (to ?? from) + base()),
  };
  installCollabHook(w, ed);
}
