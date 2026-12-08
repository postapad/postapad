// A small in-memory stand-in for the hub's policy side (docs/SYNC.md section 10.5), for tests: one owner (the
// "peer") and one guest (this editor), joined by function calls instead of a network. It follows the hub's rules for
// access (view, block, exclusive editor) and for the takeover messages, so the client can be driven end to end.
import type { Mode } from "@postapad/sync";
import type { PolicyIn, PolicyOut } from "./policy-client";

export const PEER_DEVICE = "dev-peer";
export const GUEST_DEVICE = "dev-me";

export class PolicyMemoryHub {
  mode: Mode;
  blocked = false;
  /** Device id of the editor in exclusive mode. */
  editor: string | null;
  /** The request the guest has open, if any. */
  private guestRequest: string | null = null;
  /** The request the peer has open towards the guest, if any. */
  private peerRequest: string | null = null;
  /** Messages the peer received (the owner side of the handover). */
  readonly peerInbox: PolicyIn[] = [];

  constructor(
    private readonly noteId: string,
    private readonly toGuest: (m: PolicyIn) => void,
    mode: Mode = "co-edit",
    editor: string | null = null,
  ) {
    this.mode = mode;
    this.editor = mode === "exclusive" ? (editor ?? PEER_DEVICE) : null;
  }

  guestAccess(): "edit" | "read" {
    if (this.blocked || this.mode === "view") return "read";
    if (this.mode === "exclusive" && this.editor !== GUEST_DEVICE) return "read";
    return "edit";
  }

  /** Send the current state to the guest (after subscribing, or after a change). */
  announce(): void {
    this.toGuest({
      t: "state",
      noteId: this.noteId,
      mode: this.mode,
      blocked: this.blocked,
      access: this.guestAccess(),
      editor: this.editor,
    });
  }

  // ---- the peer (owner) acts ----

  peerSetMode(mode: Mode): void {
    this.mode = mode;
    this.editor = mode === "exclusive" ? (this.editor ?? PEER_DEVICE) : null;
    this.announce();
  }

  peerBlock(blocked: boolean): void {
    this.blocked = blocked;
    this.announce();
  }

  /** The peer withdraws the request it put to the guest (cancel, or it left). */
  peerWithdraw(): void {
    const id = this.peerRequest;
    if (id === null) return;
    this.peerRequest = null;
    this.toGuest({ t: "takeover-withdrawn", noteId: this.noteId, requestId: id });
  }

  /** The peer asks the guest (the editor) to hand over. */
  peerAsk(requestId = "peer-1"): void {
    if (this.mode !== "exclusive" || this.editor !== GUEST_DEVICE) return;
    this.peerRequest = requestId;
    this.toGuest({
      t: "takeover-ask",
      noteId: this.noteId,
      requestId,
      from: { deviceId: PEER_DEVICE, name: "Peer" },
    });
  }

  /** The peer (the editor) answers the guest's request. */
  peerAnswer(accept: boolean): void {
    const id = this.guestRequest;
    if (id === null) return;
    this.guestRequest = null;
    if (accept) this.editor = GUEST_DEVICE;
    this.toGuest({ t: "takeover-result", noteId: this.noteId, requestId: id, granted: accept });
    if (accept) this.announce();
  }

  // ---- the guest sends ----

  /** A `policy` message from the guest. */
  fromGuest(m: PolicyOut): void {
    switch (m.t) {
      case "set-mode":
        this.toGuest({ t: "error", noteId: null, request: m.t, reason: "not-owner" });
        return;
      case "block":
        this.toGuest({ t: "error", noteId: m.noteId, request: m.t, reason: "not-owner" });
        return;
      case "takeover-request":
        // As the hub: outside exclusive mode the request is refused; the editor asking for itself is granted.
        if (this.mode !== "exclusive") {
          this.toGuest({ t: "error", noteId: m.noteId, request: m.t, reason: "not-exclusive" });
          return;
        }
        if (this.editor === GUEST_DEVICE) {
          this.toGuest({
            t: "takeover-result",
            noteId: this.noteId,
            requestId: m.requestId,
            granted: true,
          });
          this.announce();
          return;
        }
        if (this.guestRequest !== null) {
          // A newer request replaces the older one, which is answered "not granted".
          this.toGuest({
            t: "takeover-result",
            noteId: this.noteId,
            requestId: this.guestRequest,
            granted: false,
          });
        }
        this.guestRequest = m.requestId;
        this.peerInbox.push({
          t: "takeover-ask",
          noteId: this.noteId,
          requestId: m.requestId,
          from: { deviceId: GUEST_DEVICE, name: "Me" },
        });
        return;
      case "takeover-cancel":
        if (this.guestRequest === m.requestId) this.guestRequest = null;
        return;
      case "takeover-answer":
        if (this.peerRequest !== m.requestId) return;
        this.peerRequest = null;
        if (m.accept) this.editor = PEER_DEVICE;
        this.announce();
        return;
    }
  }
}
