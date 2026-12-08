// The guest and owner side of a live note's `policy` channel (docs/SYNC.md section 10.5), without any UI: it keeps
// the effective policy the hub sent, sends the owner's requests and the exclusive-mode handover messages, and
// applies read access to the editor.
//
// Rules this file keeps:
// - The client shows what the hub says. Requests (mode, block, takeover) change nothing until the hub answers.
// - A change of read access never lands in the middle of a composition: it waits for the composition to end, so a
//   Korean syllable being composed is neither dropped nor typed twice (same rule as incoming remote changes).
// - Accepting a handover while composing waits for the composition to end too, so the text just composed is sent
//   before the hub moves the editor role away.
// - A takeover request stays pending until the editor answers or the requester cancels. No timeout grants it.
import type { Mode, PolicyState } from "@postapad/sync";
import type { RemoteAnswer } from "../windows/edit-lock";

export type PolicyAccess = "edit" | "read";

/** A person or device named in a handover. */
export interface WhoRef {
  readonly deviceId: string;
  readonly name: string;
}

/** Messages the hub sends to this participant on the `policy` channel (the ones this client reads). */
export type PolicyIn =
  | PolicyState
  | { readonly t: "takeover-ask"; noteId: string; requestId: string; from: WhoRef }
  | { readonly t: "takeover-result"; noteId: string; requestId: string; granted: boolean }
  /** A request this editor was asked is no longer open (cancelled, the requester left, answered by the hub). */
  | { readonly t: "takeover-withdrawn"; noteId: string; requestId: string }
  /** `noteId`: the note the refused request named; null for one that names none (`set-mode`). */
  | { readonly t: "error"; noteId: string | null; request: string; reason: string };

/** Messages this participant sends. */
export type PolicyOut =
  | { readonly t: "set-mode"; mode: Mode }
  | { readonly t: "block"; noteId: string; blocked: boolean }
  | { readonly t: "takeover-request"; noteId: string; requestId: string }
  | { readonly t: "takeover-answer"; noteId: string; requestId: string; accept: boolean }
  | { readonly t: "takeover-cancel"; noteId: string; requestId: string };

export interface IncomingAsk {
  readonly requestId: string;
  readonly from: WhoRef;
}

/** This participant's own takeover request. `declined` and `unavailable` stay until dismissed or asked again. */
export interface OutgoingRequest {
  readonly requestId: string;
  readonly status: "waiting" | "declined" | "unavailable";
}

export interface PolicyView {
  readonly mode: Mode;
  readonly blocked: boolean;
  /** What the hub says this participant may do. */
  readonly access: PolicyAccess;
  /** Device id of the editor in exclusive mode. */
  readonly editor: string | null;
  /** The first policy message has arrived. */
  readonly known: boolean;
  readonly owner: boolean;
  /** Handover requests from other people, oldest first (only the current editor receives them). */
  readonly asks: readonly IncomingAsk[];
  /** An accepted handover waits for the composition in progress to end. */
  readonly handingOver: boolean;
  readonly request: OutgoingRequest | null;
  /** The hub refused the last request (`not-owner`, `unknown-note`). */
  readonly error: string | null;
}

export interface PolicyClientOptions {
  readonly noteId: string;
  /** The owner may change the mode and block edits. */
  readonly owner: boolean;
  send(message: PolicyOut): void;
  /** Make the editor read-only (`"read"`) or editable (`"edit"`); the session's `setAccess`. */
  applyAccess(access: PolicyAccess): void;
  /** A composition is active in the editor. */
  isComposing(): boolean;
  /** Calls `fn` once, when the composition that is active now has ended. Returns the function that cancels it. */
  afterComposition(fn: () => void): () => void;
  /** A unique id for a takeover request. */
  newRequestId(): string;
  /** The display name of a device id (the participant list), or null when unknown. */
  nameOf?(deviceId: string): string | null;
}

export class PolicyClient {
  private view: PolicyView;
  private readonly listeners = new Set<() => void>();
  /** The access last handed to the editor. */
  private applied: PolicyAccess | null = null;
  private waitingForEnd: (() => void) | null = null;
  private heldAnswer: { requestId: string } | null = null;
  private destroyed = false;
  /** Pending `ask` calls, settled "unavailable" when the client is destroyed. */
  private readonly enders = new Set<() => void>();

  constructor(private readonly o: PolicyClientOptions) {
    this.view = {
      mode: "co-edit",
      blocked: false,
      access: "edit",
      editor: null,
      known: false,
      owner: o.owner,
      asks: [],
      handingOver: false,
      request: null,
      error: null,
    };
  }

  state(): PolicyView {
    return this.view;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  nameOf(deviceId: string | null): string | null {
    return deviceId === null ? null : (this.o.nameOf?.(deviceId) ?? null);
  }

  /** A `policy` message from the hub. */
  receive(m: PolicyIn): void {
    if (this.destroyed) return;
    switch (m.t) {
      case "state": {
        if (m.noteId !== this.o.noteId) return;
        const lost = m.access === "read";
        this.set({
          mode: m.mode,
          blocked: m.blocked,
          access: m.access,
          editor: m.editor,
          known: true,
          // Not the editor any more: nobody can be handed anything.
          asks: lost ? [] : this.view.asks,
          handingOver: lost ? false : this.view.handingOver,
          request: m.access === "edit" ? null : this.view.request,
          error: null,
        });
        if (lost) this.heldAnswer = null;
        this.applyWhenSafe();
        return;
      }
      case "takeover-ask": {
        if (m.noteId !== this.o.noteId) return;
        if (this.view.asks.some((a) => a.requestId === m.requestId)) return;
        this.set({ asks: [...this.view.asks, { requestId: m.requestId, from: m.from }] });
        return;
      }
      case "takeover-result": {
        if (m.noteId !== this.o.noteId || this.view.request?.requestId !== m.requestId) return;
        // Granted: the new `state` follows and clears the request. Declined: keep the notice.
        if (!m.granted) this.set({ request: { requestId: m.requestId, status: "declined" } });
        return;
      }
      case "takeover-withdrawn": {
        if (m.noteId !== this.o.noteId) return;
        // Nobody waits for this answer any more: the question goes, and an accept held for a composition is dropped.
        const held = this.heldAnswer?.requestId === m.requestId;
        if (held) this.heldAnswer = null;
        if (!held && !this.view.asks.some((a) => a.requestId === m.requestId)) return;
        this.set({
          asks: this.view.asks.filter((a) => a.requestId !== m.requestId),
          ...(held ? { handingOver: false } : {}),
        });
        return;
      }
      case "error": {
        if (m.noteId !== null && m.noteId !== this.o.noteId) return;
        const r = this.view.request;
        if (m.request === "takeover-request" && r?.status === "waiting")
          this.set({ request: { requestId: r.requestId, status: "unavailable" } });
        else this.set({ error: m.reason });
        return;
      }
    }
  }

  // ---- owner ----

  setMode(mode: Mode): void {
    if (!this.view.owner || this.destroyed) return;
    this.o.send({ t: "set-mode", mode });
  }

  setBlocked(blocked: boolean): void {
    if (!this.view.owner || this.destroyed) return;
    this.o.send({ t: "block", noteId: this.o.noteId, blocked });
  }

  // ---- exclusive handover, requester side ----

  /** Ask the current editor for the note. Only while the note is read-only in exclusive mode. */
  requestTakeover(): boolean {
    const v = this.view;
    if (
      this.destroyed ||
      v.mode !== "exclusive" ||
      v.access !== "read" ||
      v.request?.status === "waiting"
    )
      return false;
    const requestId = this.o.newRequestId();
    this.set({ request: { requestId, status: "waiting" } });
    this.o.send({ t: "takeover-request", noteId: this.o.noteId, requestId });
    return true;
  }

  /**
   * A remote take over for the edit locks (`remotePolicy(ask)` in windows/edit-lock.ts): asks the editor and settles
   * with its answer. Pending until the editor answers; `signal` withdraws the request. "unavailable" when it cannot be
   * asked (not exclusive mode, already editing, a request is open) or the session ended.
   */
  ask(signal: AbortSignal): Promise<RemoteAnswer> {
    if (signal.aborted || !this.requestTakeover()) return Promise.resolve("unavailable");
    const id = this.view.request?.requestId;
    return new Promise<RemoteAnswer>((resolve) => {
      const finish = (a: RemoteAnswer): void => {
        off();
        signal.removeEventListener("abort", onAbort);
        this.enders.delete(onEnd);
        resolve(a);
      };
      const onAbort = (): void => {
        if (this.view.request?.requestId === id) this.cancelTakeover();
        finish("unavailable");
      };
      const onEnd = (): void => finish("unavailable");
      const off = this.subscribe(() => {
        const r = this.view.request;
        if (r !== null && r.requestId === id && r.status !== "waiting") {
          // The answer goes to the caller, which shows its own notice: this one is cleared (after `finish`, so the
          // change it makes is not read as another outcome).
          finish(r.status);
          this.cancelTakeover();
        } else if (r === null || r.requestId !== id)
          finish(this.view.access === "edit" ? "granted" : "unavailable");
      });
      signal.addEventListener("abort", onAbort);
      this.enders.add(onEnd);
    });
  }

  /** Withdraw a waiting request, or clear a notice about an answered one. */
  cancelTakeover(): void {
    const r = this.view.request;
    if (!r) return;
    if (r.status === "waiting")
      this.o.send({ t: "takeover-cancel", noteId: this.o.noteId, requestId: r.requestId });
    this.set({ request: null });
  }

  // ---- exclusive handover, editor side ----

  /** Answer an incoming ask. Declining is immediate; accepting waits for an active composition to end. */
  answer(requestId: string, accept: boolean): void {
    if (this.destroyed || !this.view.asks.some((a) => a.requestId === requestId)) return;
    const asks = this.view.asks.filter((a) => a.requestId !== requestId);
    if (!accept) {
      this.set({ asks });
      this.o.send({ t: "takeover-answer", noteId: this.o.noteId, requestId, accept: false });
      return;
    }
    if (this.o.isComposing()) {
      this.heldAnswer = { requestId };
      this.set({ asks, handingOver: true });
      this.armEnd();
      return;
    }
    this.set({ asks });
    this.o.send({ t: "takeover-answer", noteId: this.o.noteId, requestId, accept: true });
  }

  destroy(): void {
    this.destroyed = true;
    for (const fn of [...this.enders]) fn();
    this.waitingForEnd?.();
    this.waitingForEnd = null;
    this.listeners.clear();
  }

  // ---- internals ----

  private set(patch: Partial<PolicyView>): void {
    this.view = { ...this.view, ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  /** Hand the hub's access to the editor now, or after the composition in progress. */
  private applyWhenSafe(): void {
    if (this.o.isComposing()) {
      this.armEnd();
      return;
    }
    this.flush();
  }

  private flush(): void {
    if (this.destroyed) return;
    const access = this.view.access;
    if (this.applied !== access) {
      this.applied = access;
      this.o.applyAccess(access);
    }
  }

  private armEnd(): void {
    if (this.waitingForEnd) return;
    this.waitingForEnd = this.o.afterComposition(() => {
      this.waitingForEnd = null;
      if (this.destroyed) return;
      if (this.o.isComposing()) {
        this.armEnd(); // a new composition began before this one was seen to end
        return;
      }
      // The composed text is in the document (and sent) before the answer or the read-only switch.
      const held = this.heldAnswer;
      this.heldAnswer = null;
      if (held) {
        this.set({ handingOver: false });
        this.o.send({
          t: "takeover-answer",
          noteId: this.o.noteId,
          requestId: held.requestId,
          accept: true,
        });
      }
      this.flush();
    });
  }
}

// ---- the policy of the live note this window shows (read by the editor banners) ----

let active: PolicyClient | null = null;
const activeListeners = new Set<() => void>();

export function getActivePolicy(): PolicyClient | null {
  return active;
}

/** The session runtime sets the client when a live note opens and clears it (null) when the session ends. */
export function setActivePolicy(client: PolicyClient | null): void {
  active = client;
  for (const fn of [...activeListeners]) fn();
}

export function subscribeActivePolicy(fn: () => void): () => void {
  activeListeners.add(fn);
  return () => activeListeners.delete(fn);
}
