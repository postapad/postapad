// Who may write to a live note (docs/SYNC.md 5.2 and 10.5): the guest's role for the vault, the session mode, the
// per-note block and, in exclusive mode, the current editor. Pure functions and types; the hub holds the state.

/** A participant's role for the vault (server) or the share (live session). */
export type Role = "owner" | "editor" | "viewer";

/** Session mode: everyone with edit access, one editor at a time, or only the owner. */
export type Mode = "co-edit" | "exclusive" | "view";

/** Refusal reasons that come from policy (docs/SYNC.md 5.2). */
export type PolicyRefusal = "role-viewer" | "policy-view" | "policy-blocked" | "policy-exclusive";

export interface WriteContext {
  readonly role: Role;
  readonly mode: Mode;
  /** "Block others' edits" is on for the note. */
  readonly blocked: boolean;
  /** `exclusive` mode: this participant is the editor. */
  readonly isEditor: boolean;
}

/**
 * Why a participant may not write right now, or `null` when it may. Checked in a fixed order, so the reason is
 * stable: role, then the block, then the mode.
 */
export function writeRefusal(c: WriteContext): PolicyRefusal | null {
  if (c.role === "viewer") return "role-viewer";
  if (c.blocked && c.role !== "owner") return "policy-blocked";
  if (c.mode === "view" && c.role !== "owner") return "policy-view";
  if (c.mode === "exclusive" && !c.isEditor) return "policy-exclusive";
  return null;
}

/** The `state` message of the `policy` channel (docs/SYNC.md 10.5), per recipient. */
export interface PolicyState {
  readonly t: "state";
  readonly noteId: string;
  readonly mode: Mode;
  readonly blocked: boolean;
  readonly access: "edit" | "read";
  /** Device id of the editor in `exclusive` mode, else `null`. */
  readonly editor: string | null;
}

/** The identity carried by `takeover-ask`. */
export interface PolicyPerson {
  readonly deviceId: string;
  readonly name: string;
}

/** One message of the `policy` channel (docs/SYNC.md 10.5): a JSON object with a `t` field. */
export type PolicyMessage =
  | PolicyState
  | { readonly t: "set-mode"; readonly mode: Mode }
  | { readonly t: "block"; readonly noteId: string; readonly blocked: boolean }
  | { readonly t: "takeover-request"; readonly noteId: string; readonly requestId: string }
  | {
      readonly t: "takeover-ask";
      readonly noteId: string;
      readonly requestId: string;
      readonly from: PolicyPerson;
    }
  | {
      readonly t: "takeover-answer";
      readonly noteId: string;
      readonly requestId: string;
      readonly accept: boolean;
    }
  | {
      readonly t: "takeover-result";
      readonly noteId: string;
      readonly requestId: string;
      readonly granted: boolean;
    }
  | { readonly t: "takeover-cancel"; readonly noteId: string; readonly requestId: string }
  /** A request the editor was asked about is no longer open (withdrawn, requester left, answered by the hub). */
  | { readonly t: "takeover-withdrawn"; readonly noteId: string; readonly requestId: string }
  /**
   * A policy request was not allowed (`not-owner`, `unknown-note`, `not-exclusive`, `role-viewer`). `noteId` is the
   * note the request named; `null` for a request that names none (`set-mode`).
   */
  | {
      readonly t: "error";
      readonly noteId: string | null;
      readonly request: string;
      readonly reason: string;
    }
  /** Live share runtime, host → guest: the host invites this device to the live note (docs/SYNC.md 10.5). */
  | {
      readonly t: "share";
      readonly noteId: string;
      /** The host's vault id: the guest keys its CRDT cache with it. */
      readonly hub: string;
      readonly title: string;
      readonly mode: Mode;
    }
  /** Live share runtime, host → guest: the host stopped sharing the note. */
  | { readonly t: "unshare"; readonly noteId: string };

const MODES: readonly string[] = ["co-edit", "exclusive", "view"];

/** Parses one message; `null` for unknown `t` values or missing / mistyped fields. Twin of Rust `PolicyMessage::decode`. */
export function decodePolicyMessage(text: string): PolicyMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const s = (k: string): string | null => {
    const x = o[k];
    return typeof x === "string" ? x : null;
  };
  const b = (k: string): boolean | null => {
    const x = o[k];
    return typeof x === "boolean" ? x : null;
  };
  const mode = (): Mode | null => {
    const m = s("mode");
    return m !== null && MODES.includes(m) ? (m as Mode) : null;
  };
  const noteId = s("noteId");
  const requestId = s("requestId");
  switch (o.t) {
    case "state": {
      const m = mode();
      const blocked = b("blocked");
      const access = s("access");
      const editor = o.editor;
      if (noteId === null || m === null || blocked === null) return null;
      if (access !== "edit" && access !== "read") return null;
      if (editor !== null && typeof editor !== "string") return null;
      return { t: "state", noteId, mode: m, blocked, access, editor };
    }
    case "set-mode": {
      const m = mode();
      return m === null ? null : { t: "set-mode", mode: m };
    }
    case "block": {
      const blocked = b("blocked");
      return noteId === null || blocked === null ? null : { t: "block", noteId, blocked };
    }
    case "takeover-request":
    case "takeover-cancel":
    case "takeover-withdrawn":
      return noteId === null || requestId === null ? null : { t: o.t, noteId, requestId };
    case "takeover-ask": {
      const f = o.from;
      if (noteId === null || requestId === null || typeof f !== "object" || f === null) return null;
      const { deviceId, name } = f as Record<string, unknown>;
      if (typeof deviceId !== "string" || typeof name !== "string") return null;
      return { t: "takeover-ask", noteId, requestId, from: { deviceId, name } };
    }
    case "takeover-answer": {
      const accept = b("accept");
      if (noteId === null || requestId === null || accept === null) return null;
      return { t: "takeover-answer", noteId, requestId, accept };
    }
    case "takeover-result": {
      const granted = b("granted");
      if (noteId === null || requestId === null || granted === null) return null;
      return { t: "takeover-result", noteId, requestId, granted };
    }
    case "error": {
      const request = s("request");
      const reason = s("reason");
      // `noteId` must be present: a string, or null for a request that names no note.
      if (!("noteId" in o) || (o.noteId !== null && noteId === null)) return null;
      return request === null || reason === null
        ? null
        : { t: "error", noteId: o.noteId === null ? null : noteId, request, reason };
    }
    case "share": {
      const m = mode();
      const hub = s("hub");
      const title = s("title");
      if (noteId === null || m === null || hub === null || title === null) return null;
      return { t: "share", noteId, hub, title, mode: m };
    }
    case "unshare":
      return noteId === null ? null : { t: "unshare", noteId };
    default:
      return null;
  }
}
