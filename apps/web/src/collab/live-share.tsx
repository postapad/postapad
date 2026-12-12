// Live note shares in this app (docs/SYNC.md): "Share live…" on a note runs its hub here and invites paired devices
// over their device sessions (share/session/); an invited device joins in a live note window bound to its replica.
// The host keeps editing in its normal editor, which is bound to its own in-process replica while it shows the
// note; the hub is the only writer of the note file (the editor's own saving is switched off for it).
//
// Wiring only: the protocol, ordering and conflict rules are in session.ts and guest-store.ts.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { CONFLICT_COPY_TITLE_PREFIX, StorageError, copyTitle, ulid } from "@postapad/core";
import {
  IndexedDbYDocStore,
  openNoteHub,
  splitPrefix,
  type IdbFactoryLike,
  type Identity,
  type Mode,
  type PolicyMessage,
  type YDocStore,
} from "@postapad/sync";
import type * as Y from "yjs";
import { t, useLang } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { canWrite } from "../notes";
import {
  getBackend,
  getEntry,
  readNote,
  saveText,
  selectedId,
  subscribeNotes,
} from "../notes/store";
import { createCopy } from "../notes/recovery";
import { activeProfileId } from "../profiles/active";
import { showToast } from "../shell/toast";
import { getBindingStatus, setLiveNote, shownBase, subscribeBinding } from "../editor/binding";
import { getActiveEditor } from "../editor/commands";
import { saveNow } from "../editor/save-now";
import type { EditorAdapter } from "../editor/adapter";
import type { CollabSession } from "../editor/collab/types";
import type { Participant, Presence } from "../editor/collab/presence";
import { editLocks } from "../windows/edit-lock-page";
import { remotePolicy } from "../windows/edit-lock";
import { isMac } from "../commands/platform";
import { pairedDevices } from "../share/devices-store";
import { deviceIdentity } from "../share/identity";
import { defaultDeviceName } from "../share/pairing/default-name";
import { shareSessions, whenShareSessions } from "../share/session/app";
import type { QuestionView, ShareSessions } from "../share/session/manager";
import { ForwardQuestion } from "../share/session/ui";
import type { DeviceSession } from "../share/session/device-session";
import { ParticipantBar, useParticipants } from "./ParticipantBar";
import { PolicyClient, setActivePolicy, type PolicyIn } from "./policy-client";
import { PolicyBanners, modeLabel } from "./policy-ui";
import { ShareLiveDialog, type PeopleSource, type ShareLiveChoice } from "./ShareLiveDialog";
import { GuestStore } from "./guest-store";
import {
  CollabEndpoint,
  GuestReplica,
  HOST_HUB_LIMITS,
  HostSession,
  carryTyped,
  connectLocal,
  encodePolicy,
  sessionLink,
  shareMessage,
  type ReplicaSink,
  type ReplicaView,
} from "./session";
import { isSharedBetweenWindows } from "./local-share";
import "./live-share.css";

// ---- shared state of this window ----

interface Hosted {
  readonly noteId: string;
  readonly title: string;
  readonly hubId: string;
  readonly host: HostSession;
  readonly replica: GuestReplica;
  readonly client: PolicyClient;
  /** Device ids invited (all paired devices for "anyone"). */
  readonly invited: ReadonlySet<string>;
  readonly releases: (() => void)[];
  readonly disconnectLocal: () => void;
  readonly editor: EditorBinder;
  readonly offs: (() => void)[];
}

interface Joined {
  readonly deviceId: string;
  readonly noteId: string;
  readonly title: string;
  readonly replica: GuestReplica;
  readonly client: PolicyClient;
  readonly release: () => void;
  readonly editor: EditorBinder;
  ended: boolean;
  state: "connecting" | "live" | "offline";
}

interface Invite {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly noteId: string;
  readonly hub: string;
  readonly title: string;
  readonly mode: Mode;
}

const hosted = new Map<string, Hosted>();
let joined: Joined | null = null;
let invites: Invite[] = [];
let dialogFor: string | null = null;
const endpoints = new Map<string, CollabEndpoint>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const fn of [...listeners]) fn();
}

function useLive(): void {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    listeners.add(fn);
    const off = subscribeBinding(fn); // the shown note changed
    return () => {
      listeners.delete(fn);
      off();
    };
  }, []);
}

let ydocs: YDocStore | null = null;
function ydocStore(): YDocStore {
  // The DOM's IndexedDB is the factory the store declares structurally (its handlers take an event it ignores).
  ydocs ??= new IndexedDbYDocStore(indexedDB as unknown as IdbFactoryLike);
  return ydocs;
}
let guests: GuestStore | null = null;
function guestStore(): GuestStore {
  guests ??= new GuestStore(ydocStore(), (e) => console.warn("live share: cache write failed", e));
  return guests;
}

async function myIdentity(): Promise<Identity | null> {
  const id = await deviceIdentity()
    .load()
    .catch(() => null);
  if (!id) return null;
  const name =
    (await pairedDevices()
      .ownName()
      .catch(() => null)) ?? defaultDeviceName();
  return { deviceId: id.deviceId, name };
}

/** Text that could not go into the shared note: a `Conflict:` copy in this device's vault (never dropped). */
async function keepAsConflict(text: string): Promise<boolean> {
  try {
    await createCopy(
      getBackend(),
      splitPrefix(text).body,
      copyTitle(text, CONFLICT_COPY_TITLE_PREFIX),
    );
    showToast(
      t(
        "collab.live.conflictSaved",
        "Some of your changes couldn't go into the shared note. They are kept as a Conflict: note.",
      ),
    );
    return true;
  } catch (e) {
    console.warn("live share: could not keep a conflict copy", e);
    showToast(t("collab.live.conflictFailed", "Your changes could not be kept as a copy."));
    return false;
  }
}

// ---- binding an editor to a replica ----

/** Binds an editor to whatever replica it is handed; keeps presence and the policy client's editor side. */
class EditorBinder {
  session: CollabSession | null = null;
  presence: Presence | null = null;
  private readonly presenceListeners = new Set<() => void>();

  constructor(
    private readonly self: Identity,
    private readonly replica: () => GuestReplica,
    private readonly client: () => PolicyClient,
  ) {}

  async view(editor: EditorAdapter): Promise<ReplicaView> {
    const [{ collabBinder }, { withPresence }] = await Promise.all([
      import("../editor/collab/binding"),
      import("../editor/collab/presence"),
    ]);
    return {
      bind: (doc: Y.Doc): ReplicaSink => {
        this.unbind();
        const binder = withPresence(collabBinder(doc, { access: this.client().state().access }), {
          doc,
          self: this.self,
          send: (u) => this.replica().sendAwareness(u),
          onPresence: (p) => {
            this.presence = p;
          },
        });
        const s = editor.attachCollab(binder);
        this.session = s;
        this.presence?.announce();
        for (const fn of [...this.presenceListeners]) fn();
        return { receive: (u) => s.receive(u), defer: (fn) => s.defer(fn) };
      },
    };
  }

  unbind(): void {
    const s = this.session;
    this.session = null;
    this.presence = null;
    s?.detach();
    for (const fn of [...this.presenceListeners]) fn();
  }

  onPresence(fn: () => void): () => void {
    this.presenceListeners.add(fn);
    return () => this.presenceListeners.delete(fn);
  }

  // The policy client's editor side: access and composition order follow the bound editor.
  applyAccess = (a: "edit" | "read"): void => this.session?.setAccess(a);
  afterComposition = (fn: () => void): (() => void) => {
    let live = true;
    const s = this.session;
    if (s) s.defer(() => live && fn());
    else fn();
    return () => {
      live = false;
    };
  };
}

function policyIn(m: PolicyMessage): PolicyIn | null {
  switch (m.t) {
    case "state":
    case "takeover-ask":
    case "takeover-result":
    case "takeover-withdrawn":
    case "error":
      return m;
    default:
      return null;
  }
}

// ---- device sessions ----

let installed = false;

function attachDevice(m: ShareSessions, deviceId: string, ds: DeviceSession): void {
  const identity: Identity = { deviceId, name: m.nameOf(deviceId) || deviceId };
  const box: { ep: CollabEndpoint | null } = { ep: null };
  const s = sessionLink(
    (name) => ds.session.channel(name),
    (channel, frame) => box.ep?.receive(channel, frame),
  );
  const link = s.link;
  const ep = new CollabEndpoint(link, {
    identity,
    hostFor: (noteId) => {
      const h = hosted.get(noteId);
      return h?.invited.has(deviceId) ? h.host : null;
    },
    guestFor: (noteId) =>
      joined?.deviceId === deviceId && joined.noteId === noteId && !joined.ended
        ? joined.replica
        : null,
    invited: (msg) => {
      if (msg.t === "share") onInvite(m, deviceId, msg);
      else onUnshare(deviceId, msg.noteId);
    },
  });
  box.ep = ep;
  endpoints.get(deviceId)?.close();
  endpoints.set(deviceId, ep);
  for (const h of hosted.values())
    if (h.invited.has(deviceId)) link.send("policy", encodePolicy(inviteOf(h)));
  if (joined?.deviceId === deviceId && !joined.ended) joined.replica.attach(link);
  let opened = false;
  const offState = ds.session.onState((s) => {
    if (s !== "open") return;
    // A resumed link: the join runs again and carries what either side missed (docs/SYNC.md 10.3).
    if (opened && joined?.deviceId === deviceId && !joined.ended) joined.replica.resume();
    opened = true;
  });
  ds.onEnd(() => {
    offState();
    s.close();
    ep.close();
    if (endpoints.get(deviceId) === ep) endpoints.delete(deviceId);
    if (joined?.deviceId === deviceId && !joined.ended) joined.replica.detachLink();
    changed();
  });
}

/** Starts listening for live shares on device sessions (called once at start-up; creates nothing by itself). */
export function installLiveShares(): void {
  if (installed) return;
  installed = true;
  whenShareSessions((m) => {
    m.onDeviceSession((deviceId, ds) => {
      attachDevice(m, deviceId, ds);
    });
  });
}

const inviteOf = (h: Hosted): PolicyMessage =>
  shareMessage(h.noteId, h.hubId, h.title, h.host.hub.currentMode());

function onInvite(
  m: ShareSessions,
  deviceId: string,
  msg: Extract<PolicyMessage, { t: "share" }>,
): void {
  if (joined && !joined.ended && joined.noteId === msg.noteId) return; // already in it
  if (invites.some((i) => i.deviceId === deviceId && i.noteId === msg.noteId)) return;
  invites = [
    ...invites,
    {
      deviceId,
      deviceName: m.nameOf(deviceId) || deviceId,
      noteId: msg.noteId,
      hub: msg.hub,
      title: msg.title,
      mode: msg.mode,
    },
  ];
  changed();
}

function onUnshare(deviceId: string, noteId: string): void {
  invites = invites.filter((i) => !(i.deviceId === deviceId && i.noteId === noteId));
  if (joined?.deviceId === deviceId && joined.noteId === noteId && !joined.ended) {
    joined.ended = true;
    joined.replica.detachLink();
    joined.client.receive({
      t: "state",
      noteId,
      mode: "view",
      blocked: true,
      access: "read",
      editor: null,
    });
  }
  changed();
}

// ---- hosting ----

function shownNote(): string | null {
  const st = getBindingStatus();
  return st.readOnly === "loading" || st.readOnly === "none-selected" ? null : st.id;
}

const sharedWindowsReason = (): string =>
  t(
    "collab.live.sharedWindows",
    "This note is open in other windows of this device. Close them to share it live.",
  );

/** Browser tests only: hosting waits here after the editor stopped saving, until the test lets it go on. */
let startGate: { held(): Promise<void>; waiting: boolean; release(): void } | null = null;

async function startHosting(noteId: string, choice: ShareLiveChoice): Promise<void> {
  if (hosted.has(noteId)) return;
  // One hub per note: a note shared between the windows of this device already has one (collab/local-share.ts).
  if (isSharedBetweenWindows(noteId)) {
    showToast(sharedWindowsReason());
    return;
  }
  const me = await myIdentity();
  if (!me) {
    showToast(t("collab.live.pairFirst", "Pair a device first to share a note live."));
    return;
  }
  const m = shareSessions();
  const devices = await pairedDevices().list();
  const invited = new Set(
    choice.who.kind === "link"
      ? devices.map((d) => d.deviceId)
      : choice.who.ids.filter((id) => devices.some((d) => d.deviceId === id)),
  );
  // The hub becomes the note's only writer: no new saves from the editor, then what is pending is written.
  setLiveNote(noteId, true);
  let started = false;
  try {
    await saveNow();
    if (import.meta.env.VITE_E2E && startGate) await startGate.held(); // browser tests: a slow hub start
    const rec = await readNote(noteId);
    if (!rec) throw new Error("note not found");
    const hubId = activeProfileId();
    const store = ydocStore();
    const hub = await openNoteHub({
      store,
      hubId,
      noteId: rec.id,
      file: rec.text,
      newLineageId: () => ulid(),
      hub: { host: me, limits: HOST_HUB_LIMITS },
      keepCopy: keepAsConflict,
    });
    hub.setMode(choice.mode);
    hub.setBlocked(choice.blocked);
    let rev = rec.rev;
    let writes = 0;
    const host = new HostSession({
      hub,
      hubId,
      store,
      write: async (text) => {
        writes++;
        try {
          rev = await saveText(rec.id, text, rev);
          return { ok: true };
        } catch (e) {
          if (!(e instanceof StorageError) || e.code !== "conflict") throw e;
          const cur = await readNote(rec.id);
          if (!cur) throw e;
          rev = cur.rev;
          return { ok: false, file: cur.text };
        } finally {
          writes--;
        }
      },
      conflict: keepAsConflict,
      refused: () => void stopHosting(rec.id),
      onError: (e) => console.warn("live share: the note could not be stored yet", e),
    });
    // The saved state held a change the file lacked (or it was merged with an outside edit): write it now.
    if (hub.unwritten()) void host.settle();
    const box: { h: Hosted | null } = { h: null };
    const replica = await GuestReplica.open({
      noteId: rec.id,
      hub: hubId,
      store: null,
      events: {
        policy: (msg) => {
          const p = policyIn(msg);
          if (p) box.h?.client.receive(p);
        },
        awareness: (u) => box.h?.editor.presence?.receive(u),
        conflict: (text) => void keepAsConflict(text),
      },
    });
    let n = 0;
    const editor: EditorBinder = new EditorBinder(
      me,
      () => replica,
      () => client,
    );
    const client: PolicyClient = new PolicyClient({
      noteId: rec.id,
      owner: true,
      send: (msg) => replica.sendPolicy(msg),
      applyAccess: editor.applyAccess,
      isComposing: () => getActiveEditor()?.isComposing() ?? false,
      afterComposition: editor.afterComposition,
      newRequestId: () => `${me.deviceId}-${String(++n)}`,
      nameOf: (id) => (id === me.deviceId ? me.name : m.nameOf(id) || null),
    });
    const disconnectLocal = connectLocal(host, replica, me, "owner");
    const h: Hosted = {
      noteId: rec.id,
      title: copyTitle(rec.text, ""),
      hubId,
      host,
      replica,
      client,
      invited,
      releases: [...invited].map((id) => m.want(id)),
      disconnectLocal,
      editor,
      offs: [],
    };
    box.h = h;
    hosted.set(rec.id, h);
    started = true;
    for (const id of invited) endpoints.get(id)?.link.send("policy", encodePolicy(inviteOf(h)));
    // The note changed outside the session (another window, a sync tool): the hub takes it in, or starts over.
    let checking = false;
    const external = async (): Promise<void> => {
      if (checking) return;
      checking = true;
      try {
        for (let tries = 0; tries < 2; tries++) {
          const e = getEntry(rec.id);
          if (!e || e.rev === rev || writes > 0 || !hosted.has(rec.id)) return;
          const cur = await readNote(rec.id);
          if (!cur || cur.rev === rev || writes > 0) return;
          const r = host.externalChange(cur.text, () => ulid());
          if (r !== "flush-first") {
            rev = cur.rev;
            return;
          }
          await host.settle(); // the write meets the revision conflict and merges
        }
      } finally {
        checking = false;
      }
    };
    // The editor's base is what its binding last loaded or saved, not the file just read: an outside change it has not
    // reloaded yet is in the hub's text and must not count as typed here.
    h.offs.push(
      followEditor(h, shownBase(rec.id)),
      client.subscribe(changed),
      subscribeNotes(() => void external()),
    );
    changed();
  } finally {
    if (!started) setLiveNote(noteId, false);
  }
}

/**
 * Binds the main editor to the host's replica while it shows the shared note; the policy banners follow it.
 *
 * `base`: the stored text the editor's text of the note is based on (the binding's shownBase when hosting starts).
 * The editor stopped saving the note before the hub was ready, and binding shows the replica's text in it: what was
 * typed in between first goes into the replica as an edit of this device (carryTyped), so no keystroke typed while
 * sharing starts is dropped. Only for the editor that showed the note from the start and kept showing it; an overlap
 * with what the hub has (an outside change) is kept as a `Conflict:` copy, never written over it.
 */
function followEditor(h: Hosted, base: string | null): () => void {
  let bound: EditorAdapter | null = null;
  let seq = 0;
  const first = shownNote() === h.noteId ? getActiveEditor() : null;
  let carry: { ed: EditorAdapter; base: string } | null =
    first && base !== null ? { ed: first, base } : null;
  /** Puts what `ed` typed since `carry.base` into `doc` before the editor is bound to it (once). */
  const carryTypedIn = (ed: EditorAdapter, doc: Y.Doc): void => {
    const c = carry;
    carry = null;
    if (c?.ed !== ed) return;
    const overlap = carryTyped(doc, c.base, ed.getValue());
    if (overlap !== null) void keepAsConflict(overlap);
  };
  const sync = (): void => {
    const ed = getActiveEditor();
    const want = shownNote() === h.noteId ? ed : null;
    if (want === bound) return;
    const mine = ++seq;
    h.replica.setView(null);
    h.editor.unbind();
    bound = want;
    // Another editor, or the note left and shown again: its text is the binding's, not typed meanwhile.
    if (!want || want !== carry?.ed) carry = null;
    setActivePolicy(want ? h.client : null);
    if (!want) return;
    void h.editor.view(want).then((v) => {
      if (mine !== seq) return;
      h.replica.setView({
        bind: (doc) => {
          carryTypedIn(want, doc);
          return v.bind(doc);
        },
      });
    });
  };
  editLocks().setRemote((id) =>
    id.toUpperCase() === h.noteId.toUpperCase() &&
    h.client.state().mode === "exclusive" &&
    h.client.state().access === "read"
      ? remotePolicy((signal) => h.client.ask(signal))
      : null,
  );
  const off = subscribeBinding(sync);
  sync();
  return () => {
    off();
    seq++;
    editLocks().setRemote(null);
    h.replica.setView(null);
    h.editor.unbind();
    if (bound) setActivePolicy(null);
    bound = null;
  };
}

async function stopHosting(noteId: string): Promise<void> {
  const h = hosted.get(noteId);
  if (!h) return;
  hosted.delete(noteId);
  for (const id of h.invited)
    endpoints.get(id)?.link.send("policy", encodePolicy({ t: "unshare", noteId }));
  for (const off of h.offs.splice(0)) off();
  for (const ep of endpoints.values()) ep.dropHost(h.host);
  h.disconnectLocal();
  try {
    await h.host.stop();
  } finally {
    h.client.destroy();
    for (const r of h.releases.splice(0)) r();
    setLiveNote(noteId, false);
    changed();
  }
}

// ---- joining ----

async function joinInvite(inv: Invite): Promise<void> {
  invites = invites.filter((i) => i !== inv);
  if (joined && !joined.ended) await leaveJoined();
  const me = await myIdentity();
  if (!me) return;
  const m = shareSessions();
  const box: { j: Joined | null } = { j: null };
  const replica = await GuestReplica.open({
    noteId: inv.noteId,
    hub: inv.hub,
    store: guestStore(),
    events: {
      policy: (msg) => {
        const p = policyIn(msg);
        if (p) box.j?.client.receive(p);
      },
      awareness: (u) => box.j?.editor.presence?.receive(u),
      conflict: (text) => void keepAsConflict(text),
      state: (s) => {
        if (box.j) {
          box.j.state = s;
          changed();
        }
      },
    },
  });
  let n = 0;
  const editor: EditorBinder = new EditorBinder(
    me,
    () => replica,
    () => client,
  );
  const client: PolicyClient = new PolicyClient({
    noteId: inv.noteId,
    owner: false,
    send: (msg) => replica.sendPolicy(msg),
    applyAccess: editor.applyAccess,
    isComposing: () => guestEditor?.isComposing() ?? false,
    afterComposition: editor.afterComposition,
    newRequestId: () => `${me.deviceId}-${String(++n)}`,
    nameOf: (id) => (id === me.deviceId ? me.name : m.nameOf(id) || null),
  });
  const j: Joined = {
    deviceId: inv.deviceId,
    noteId: inv.noteId,
    title: inv.title,
    replica,
    client,
    release: m.want(inv.deviceId),
    editor,
    ended: false,
    state: "connecting",
  };
  box.j = j;
  joined = j;
  client.subscribe(changed);
  const ep = endpoints.get(inv.deviceId);
  if (ep) replica.attach(ep.link);
  changed();
}

async function leaveJoined(): Promise<void> {
  const j = joined;
  if (!j) return;
  joined = null;
  j.ended = true;
  j.replica.setView(null);
  j.editor.unbind();
  j.client.destroy();
  j.release();
  await j.replica.close();
  changed();
}

/** "Save a copy": the shared note's text as a new note in this device's vault. */
async function saveGuestCopy(j: Joined): Promise<void> {
  const text = j.replica.text();
  try {
    await createCopy(getBackend(), splitPrefix(text).body, copyTitle(text, ""));
    showToast(t("collab.live.copySaved", "Saved a copy in your notes."));
  } catch (e) {
    console.warn("live share: could not save a copy", e);
    showToast(t("collab.live.copyFailed", "The copy could not be saved."));
  }
}

// ---- commands ----

const isHosting = (id: string | null): boolean => id !== null && hosted.has(id);

export function registerLiveShareCommands(): void {
  installLiveShares();
  registerCommand({
    id: "collab.shareLive",
    title: () => t("cmd.collab.shareLive", "Share live…"),
    description: () =>
      t("cmd.collab.shareLive.desc", "Edit this note together with your paired devices"),
    enabled: () => {
      const id = selectedId();
      return canWrite() && id !== null && getEntry(id) !== undefined && !isHosting(id);
    },
    run: () => {
      if (isSharedBetweenWindows(selectedId())) {
        showToast(sharedWindowsReason());
        return;
      }
      dialogFor = selectedId();
      changed();
    },
  });
  registerCommand({
    id: "collab.stopShare",
    title: () => t("cmd.collab.stopShare", "Stop sharing live"),
    enabled: () => isHosting(selectedId()),
    run: () => {
      const id = selectedId();
      return id ? stopHosting(id) : undefined;
    },
  });
  registerCommand({
    id: "collab.blockOthers",
    title: () => t("collab.policy.blockOthers", "Block others' edits"),
    enabled: () => isHosting(selectedId()),
    checked: () => {
      const id = selectedId();
      return id !== null && hosted.get(id)?.client.state().blocked === true;
    },
    run: () => {
      const id = selectedId();
      const c = id ? hosted.get(id)?.client : undefined;
      c?.setBlocked(!c.state().blocked);
    },
  });
  registerMenuItems(NOTES_MENU, [
    "-",
    "collab.shareLive",
    "collab.blockOthers",
    "collab.stopShare",
  ]);
}

// ---- UI ----

/** People for the share dialog: the paired devices. */
const pairedPeople: PeopleSource = {
  load: async () => (await pairedDevices().list()).map((d) => ({ id: d.deviceId, name: d.name })),
};

let guestEditor: EditorAdapter | null = null;

/** Mounted once in the shell: the share dialog, invitations, the host's strip and the guest's live note window. */
export function LiveShareHost() {
  useLang();
  useLive();
  const shownId = selectedId();
  const h = shownId ? hosted.get(shownId) : undefined;
  return (
    <>
      <ShareLiveDialog
        open={dialogFor !== null}
        people={pairedPeople}
        onClose={() => {
          dialogFor = null;
          changed();
        }}
        onStart={(choice) => {
          const id = dialogFor;
          dialogFor = null;
          changed();
          if (id)
            startHosting(id, choice).catch((e: unknown) => {
              console.warn("live share: could not start", e);
              showToast(t("collab.live.startFailed", "Live sharing could not start."));
            });
        }}
      />
      {h ? <HostStrip h={h} /> : null}
      <LiveQuestions />
      {invites.length > 0 ? <InviteList /> : null}
      {joined ? <GuestWindow j={joined} /> : null}
    </>
  );
}

function usePresence(b: EditorBinder): Participant[] {
  const [p, setP] = useState<Presence | null>(b.presence);
  useEffect(() => {
    setP(b.presence);
    return b.onPresence(() => setP(b.presence));
  }, [b]);
  return useParticipants(p);
}

function HostStrip({ h }: { h: Hosted }) {
  const participants = usePresence(h.editor);
  return (
    <div
      class="live-strip"
      data-testid="live-host-strip"
      role="region"
      aria-label={t("collab.live.hosting", "Shared live")}
    >
      <ParticipantBar
        participants={participants}
        badge={t("collab.live.badge", "Live · {mode}", { mode: modeLabel(h.client.state().mode) })}
      />
      <button
        type="button"
        class="btn btn--sm"
        data-testid="live-stop"
        onClick={() => void stopHosting(h.noteId)}
      >
        {t("cmd.collab.stopShare", "Stop sharing live")}
      </button>
    </div>
  );
}

/** The "continue through the relay?" questions of the devices a live note needs (never in the modal Receive dialog). */
function LiveQuestions() {
  const [questions, setQuestions] = useState<readonly QuestionView[]>([]);
  useEffect(() => {
    let off: (() => void) | null = null;
    const cancel = whenShareSessions((m) => {
      const update = (): void => setQuestions(m.getState().questions.filter((q) => q.live));
      update();
      off = m.subscribe(update);
    });
    return () => {
      cancel();
      off?.();
    };
  }, []);
  if (questions.length === 0) return null;
  return (
    <div
      class="live-questions"
      role="region"
      aria-label={t("collab.live.invites", "Live note invitations")}
    >
      {questions.map((q, i) => (
        <ForwardQuestion key={q.key} q={q} index={i} />
      ))}
    </div>
  );
}

function InviteList() {
  return (
    <div
      class="live-invites"
      role="region"
      aria-label={t("collab.live.invites", "Live note invitations")}
    >
      {invites.map((i) => (
        <div
          key={`${i.deviceId}:${i.noteId}`}
          class="live-invite"
          role="alert"
          data-testid="live-invite"
        >
          <p>
            {t("collab.live.invite", "{device} shares “{title}” live.", {
              device: i.deviceName,
              title: i.title,
            })}
          </p>
          <div class="live-invite-actions">
            <button
              type="button"
              class="btn btn--sm btn--primary"
              data-testid="live-join"
              onClick={() => void joinInvite(i)}
            >
              {t("collab.live.join", "Join")}
            </button>
            <button
              type="button"
              class="btn btn--sm"
              data-testid="live-decline"
              onClick={() => {
                invites = invites.filter((x) => x !== i);
                changed();
              }}
            >
              {t("collab.live.notNow", "Not now")}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** The guest's live note: its own editor, bound to the replica (the note is not in this device's vault). */
function GuestWindow({ j }: { j: Joined }) {
  const ref = useRef<HTMLDialogElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const participants = usePresence(j.editor);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);
  useEffect(() => {
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    let ed: EditorAdapter | null = null;
    void import("../editor/cm-editor").then(async ({ CmEditor }) => {
      if (isCancelled() || !host.current) return;
      const created = new CmEditor(host.current, {
        label: t("collab.live.editorLabel", "Shared note text"),
        placeholder: t("collab.live.waiting", "Waiting for the shared note…"),
        mode: "formatted",
        isMac,
      });
      ed = created;
      guestEditor = created;
      // Nothing can be typed before the shared text is in (it would be replaced by it).
      created.setReadOnly(true);
      const view = await j.editor.view(created);
      if (isCancelled()) return;
      j.replica.setView({
        bind: (doc) => {
          const sink = view.bind(doc);
          created.setReadOnly(false);
          return sink;
        },
      });
    });
    return () => {
      cancelled = true;
      j.replica.setView(null);
      j.editor.unbind();
      if (guestEditor === ed) guestEditor = null;
      ed?.destroy();
    };
  }, [j]);
  const status = j.ended
    ? t("collab.live.ended", "The owner stopped sharing. You can still save a copy.")
    : j.state === "live"
      ? null
      : j.state === "offline"
        ? t("collab.live.offline", "Offline. Your changes are kept and sent when you're back.")
        : t("collab.live.connecting", "Connecting…");
  return (
    <dialog
      ref={ref}
      class="dialog live-guest"
      data-testid="live-guest"
      aria-labelledby="live-guest-title"
      onCancel={(e) => e.preventDefault()}
    >
      <div class="dialog-body">
        <h2 id="live-guest-title">{j.title}</h2>
        <ParticipantBar
          participants={participants}
          badge={t("collab.live.badge", "Live · {mode}", {
            mode: modeLabel(j.client.state().mode),
          })}
        />
        {status ? (
          <p class="editor-banner" role="status" data-testid="live-guest-status">
            {status}
          </p>
        ) : null}
        <PolicyBanners client={j.client} />
        <div class="live-guest-editor" ref={host} data-testid="live-guest-editor" />
        <div class="dialog-actions">
          <button type="button" data-testid="live-save-copy" onClick={() => void saveGuestCopy(j)}>
            {t("collab.live.saveCopy", "Save a copy")}
          </button>
          <button type="button" data-testid="live-leave" onClick={() => void leaveJoined()}>
            {t("collab.live.leave", "Leave")}
          </button>
        </div>
      </div>
    </dialog>
  );
}

// ---- browser tests (VITE_E2E builds only) ----

if (import.meta.env.VITE_E2E) {
  (globalThis as { __postapadLiveTest?: unknown }).__postapadLiveTest = {
    holdHostStart: (on: boolean): void => {
      if (on) {
        let open = (): void => undefined;
        const gate = new Promise<void>((r) => (open = r));
        const g = {
          waiting: false,
          held: () => {
            g.waiting = true;
            return gate;
          },
          release: open,
        };
        startGate = g;
      } else {
        startGate?.release();
        startGate = null;
      }
    },
    hostStartHeld: (): boolean => startGate?.waiting === true,
    hostText: (noteId: string): string | null => hosted.get(noteId)?.host.hub.text() ?? null,
    guestText: (): string | null => joined?.replica.text() ?? null,
    guestLive: (): boolean => joined?.replica.isLive() === true,
    holdGuestOutgoing: (on: boolean): void => joined?.replica.holdOutgoing(on),
    hostMode: (noteId: string): string | null => hosted.get(noteId)?.host.hub.currentMode() ?? null,
  };
}
