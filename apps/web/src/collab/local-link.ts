// The link between the windows of one device that share a note (docs/SYNC.md "Local windows"): one BroadcastChannel
// per note (`postapad[:p:<profile>]:note-live-<ID>`), every message tagged with the sender's page id. DOM-free apart
// from the port it is handed, so it runs in unit tests over a fake channel.
//
// Order: a BroadcastChannel delivers the messages of one sender in the order they were sent. Frames carry a sequence
// number per sender and receiver; a receiver that sees a number it did not expect (it started listening late, or a
// message was lost) reports a gap and the guest joins again from its state vector. Nothing is ordered by a timer.
import type { CollabChannel, CollabLink } from "./session";

/** Which kind of window shows the note (for the "also open in" list). */
export type LocalWindowKind = "main" | "note";

/** One other window showing the note. */
export interface SharedWindow {
  readonly id: string;
  readonly kind: LocalWindowKind;
}

/**
 * The windows a lock snapshot lists for a note, without `self`: each holds `<prefix><kind>:<window id>` while it shows
 * the note (`prefix` is the note's view-lock prefix).
 */
export function windowsOfLocks(
  names: readonly (string | undefined)[],
  prefix: string,
  self: string,
): SharedWindow[] {
  const out = new Map<string, SharedWindow>();
  for (const name of names) {
    if (!name?.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const at = rest.indexOf(":");
    if (at < 0) continue;
    const kind = rest.slice(0, at);
    const id = rest.slice(at + 1);
    if ((kind !== "main" && kind !== "note") || id === "" || id === self) continue;
    out.set(id, { id, kind });
  }
  return [...out.values()];
}

export type LocalMessage =
  /** A window shows the note and wants its host (sent at start and whenever a holder appears). */
  | { t: "hello"; from: string }
  /** The window that holds the note's edit lock: guests join it (`epoch` grows with each hub it starts). */
  | { t: "host"; from: string; epoch: number }
  /** The window that holds the note's edit lock, before it runs a hub: guests answer with "hello". */
  | { t: "holder"; from: string }
  /**
   * The window that holds the note's edit lock does not share it (an inline box edits it there, or it is shared live
   * with other devices): sent as the answer to "hello" and when it starts holding. A guest that never joined stops
   * waiting and shows the note as with the option off (read-only, Take over).
   */
  | { t: "solo"; from: string }
  /** The window stops showing the note (or goes away). */
  | { t: "bye"; from: string }
  /** A collab frame for one window. */
  | {
      t: "frame";
      from: string;
      to: string;
      seq: number;
      channel: CollabChannel;
      bytes: Uint8Array;
    }
  /** A guest asks the host to answer once everything it sent before is stored. */
  | { t: "flush"; from: string; to: string; id: number }
  | { t: "flushed"; from: string; to: string; id: number; ok: boolean }
  /** The set of windows showing the note changed: count again. */
  | { t: "views"; from: string }
  /** Toolbar actions on another window: bring it to the front / close it (a main window leaves the note). */
  | { t: "show"; from: string; to: string }
  | { t: "close"; from: string; to: string };

/** What a window knows about its part in sharing the note it shows, for the answers below. */
export interface HolderState {
  /** It holds the note's edit lock. */
  readonly holds: boolean;
  /** It runs the note's hub for other windows (or is starting it). */
  readonly hosting: boolean;
  /** It is a guest of another window's hub (or waits to be one). */
  readonly guest: boolean;
  /** The note is live here (a live share with other devices, or this window's own hub). */
  readonly live: boolean;
}

/**
 * The answer to a "hello": "host" (it runs the hub, starting it if needed), "solo" (it holds the note while a live
 * share with other devices runs here: that hub is the only one), or nothing (it does not hold the note).
 */
export function helloAnswer(s: HolderState): "host" | "solo" | null {
  if (!s.holds && !s.hosting) return null;
  if (!s.hosting && !s.guest && s.live) return "solo";
  return "host";
}

/**
 * A window that answered "solo" while a live share ran here sees the note stop being live: when it still holds the
 * note unshared it says "holder", so the windows that stopped waiting for a host join it (they never see a lock
 * change of their own, the lock stayed here).
 */
export function holderAfterLive(s: HolderState & { readonly saidSolo: boolean }): boolean {
  return s.saidSolo && !s.live && s.holds && !s.hosting && !s.guest;
}

const NS = "postapad";
const CHANNELS: readonly CollabChannel[] = ["sync", "awareness", "policy"];

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length < 200;

/** Checks a received message; anything that is not one of ours is dropped. */
export function parseLocalMessage(raw: unknown): LocalMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o.ns !== NS || !isStr(o.from)) return null;
  const from = o.from;
  switch (o.t) {
    case "hello":
    case "bye":
    case "views":
    case "holder":
    case "solo":
      return { t: o.t, from };
    case "host":
      return typeof o.epoch === "number" && Number.isSafeInteger(o.epoch)
        ? { t: "host", from, epoch: o.epoch }
        : null;
    case "frame":
      return isStr(o.to) &&
        typeof o.seq === "number" &&
        Number.isSafeInteger(o.seq) &&
        CHANNELS.includes(o.channel as CollabChannel) &&
        o.bytes instanceof Uint8Array
        ? {
            t: "frame",
            from,
            to: o.to,
            seq: o.seq,
            channel: o.channel as CollabChannel,
            bytes: o.bytes,
          }
        : null;
    case "flush":
      return isStr(o.to) && typeof o.id === "number"
        ? { t: "flush", from, to: o.to, id: o.id }
        : null;
    case "flushed":
      return isStr(o.to) && typeof o.id === "number" && typeof o.ok === "boolean"
        ? { t: "flushed", from, to: o.to, id: o.id, ok: o.ok }
        : null;
    case "show":
    case "close":
      return isStr(o.to) ? { t: o.t, from, to: o.to } : null;
    default:
      return null;
  }
}

/** The part of a BroadcastChannel the link uses. */
export interface PortLike {
  postMessage(message: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

/** Distributes everything after `Omit` over each member of the union. */
type Outgoing = LocalMessage extends infer M
  ? M extends LocalMessage
    ? Omit<M, "from">
    : never
  : never;

export interface LocalLinkEvents {
  /** Any message for this window or for all (frames already checked for order). */
  message(m: LocalMessage): void;
  /** Frames from `from` arrived out of order: what was missed must be fetched again (a new join). */
  gap(from: string): void;
}

export class LocalLink {
  /** Last sequence number sent to each window. */
  private readonly sent = new Map<string, number>();
  /** Last sequence number received from each window. */
  private readonly received = new Map<string, number>();
  private closed = false;

  constructor(
    private readonly port: PortLike,
    readonly self: string,
    private readonly events: LocalLinkEvents,
  ) {
    port.onmessage = (ev) => {
      this.onMessage(ev.data);
    };
  }

  post(m: Outgoing): void {
    if (this.closed) return;
    this.port.postMessage({ ...m, ns: NS, from: this.self });
  }

  /** The collab link to window `to`: frames numbered per receiver. */
  linkTo(to: string): CollabLink {
    return {
      send: (channel, frame) => {
        const seq = (this.sent.get(to) ?? 0) + 1;
        this.sent.set(to, seq);
        this.post({ t: "frame", to, seq, channel, bytes: frame.slice() });
      },
    };
  }

  /** Window `peer` went away (its page id is never used again): forget its numbering. */
  forget(peer: string): void {
    this.sent.delete(peer);
    this.received.delete(peer);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.port.onmessage = null;
    this.port.close();
  }

  private onMessage(raw: unknown): void {
    if (this.closed) return;
    const m = parseLocalMessage(raw);
    if (!m || m.from === this.self) return;
    if ("to" in m && m.to !== this.self) return;
    if (m.t === "frame") {
      const last = this.received.get(m.from) ?? 0;
      this.received.set(m.from, m.seq);
      if (m.seq !== last + 1) {
        this.events.gap(m.from);
        return; // the new join brings what this frame and the missed ones carried
      }
    }
    this.events.message(m);
  }
}
