// RPC message schema between a plugin frame and the host (docs/PLUGINS.md section 5). Messages are
// structured-clone data sent over one MessagePort. Both sides may send requests; ids are per sender.

import {
  checkApplyParams,
  type ApplyResult,
  type ItemOp,
  type NotesDelta,
  type SnapshotPage,
} from "./data";
import type { SlotName, ViewPlacement } from "./manifest";
import { isAppendText, isIdempotencyKey } from "./append";
import { isPermission, originOf, socketOrigin, type Permission } from "./permissions";
import {
  estimateSize,
  hasControlChars,
  isJsonValue,
  isNoteId,
  isPlainObject,
  utf8Length,
  type JsonValue,
} from "./util";
import { isAvailableIn, PLUGIN_API } from "./version";

/** Largest message either side accepts (estimated structured-clone size). */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Default per-plugin quota of `storage` data. */
export const STORAGE_QUOTA_BYTES = 5 * 1024 * 1024;

export type RpcErrorCode =
  /** Method or event unknown to this host (feature detection). */
  | "unsupported"
  /** The plugin lacks the permission the method needs. */
  | "permission"
  /** Message or params failed validation. */
  | "invalid"
  | "too-large"
  | "rate-limited"
  | "not-found"
  /** `storage` quota exceeded. */
  | "quota"
  /** Temporarily not possible (feature off, net origin granted but not active until reload, …). */
  | "unavailable"
  | "failed"
  /** The user declined a dialog the app showed for the call (a new group for `notes.create`). */
  | "declined"
  /** The port closed before an answer arrived. */
  | "closed";

export interface RpcError {
  code: RpcErrorCode;
  /** Plain-English detail for logs; never shown as HTML. */
  message?: string;
}

export interface RequestMessage {
  id: number;
  method: string;
  params: unknown;
}
export type ResponseMessage = { id: number; result: unknown } | { id: number; error: RpcError };
export interface EventMessage {
  event: string;
  data: unknown;
}
export type RpcMessage = RequestMessage | ResponseMessage | EventMessage;

const ERROR_CODES: readonly string[] = [
  "unsupported",
  "permission",
  "invalid",
  "too-large",
  "rate-limited",
  "not-found",
  "quota",
  "unavailable",
  "failed",
  "declined",
  "closed",
];
const NAME_RE = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;
const MAX_ID = 2 ** 31 - 1;

function isRequestId(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= MAX_ID;
}

/**
 * Classifies a raw incoming message by its envelope only (exact keys, id range, name syntax, size).
 * Params, results and event data are checked separately per method.
 */
export function parseMessage(
  raw: unknown,
): { ok: true; message: RpcMessage } | { ok: false; error: RpcError } {
  const bad = (message: string) => ({
    ok: false as const,
    error: { code: "invalid" as const, message },
  });
  if (estimateSize(raw, MAX_MESSAGE_BYTES) > MAX_MESSAGE_BYTES) {
    return { ok: false, error: { code: "too-large" } };
  }
  if (!isPlainObject(raw)) return bad("message must be an object");
  const keys = Object.keys(raw).sort().join(",");
  if (keys === "id,method,params") {
    if (!isRequestId(raw.id)) return bad("bad id");
    if (typeof raw.method !== "string" || raw.method.length > 64 || !NAME_RE.test(raw.method)) {
      return bad("bad method name");
    }
    return { ok: true, message: { id: raw.id, method: raw.method, params: raw.params } };
  }
  if (keys === "id,result") {
    if (!isRequestId(raw.id)) return bad("bad id");
    return { ok: true, message: { id: raw.id, result: raw.result } };
  }
  if (keys === "error,id") {
    if (!isRequestId(raw.id)) return bad("bad id");
    const e = raw.error;
    if (!isPlainObject(e) || typeof e.code !== "string") return bad("bad error");
    const code = (ERROR_CODES.includes(e.code) ? e.code : "failed") as RpcErrorCode;
    const message = typeof e.message === "string" ? e.message.slice(0, 500) : undefined;
    return {
      ok: true,
      message: { id: raw.id, error: message === undefined ? { code } : { code, message } },
    };
  }
  if (keys === "data,event") {
    if (typeof raw.event !== "string" || raw.event.length > 64 || !NAME_RE.test(raw.event)) {
      return bad("bad event name");
    }
    return { ok: true, message: { event: raw.event, data: raw.data } };
  }
  return bad("unknown envelope");
}

export function isRequest(m: RpcMessage): m is RequestMessage {
  return "method" in m;
}
export function isEvent(m: RpcMessage): m is EventMessage {
  return "event" in m;
}

// ---------------------------------------------------------------------------------------------
// Payload types

export type Surface =
  | { kind: "view"; id: string; placement: ViewPlacement }
  | { kind: "slot"; id: string; slot: SlotName }
  /** API 1.2: the plugin's settings page inside Settings > Plugins. */
  | { kind: "settings" }
  /** No visible surface (commands, importers, exporters only). */
  | { kind: "background" };

export interface Theme {
  scheme: "light" | "dark";
  /** CSS custom property name (`--…`) → value. */
  tokens: Record<string, string>;
}

export interface HelloResult {
  /** API version the host speaks. */
  api: string;
  pluginId: string;
  version: string;
  /** UI language tag, e.g. `en`, `ko`. */
  locale: string;
  /** Permissions in force (requested and granted). */
  permissions: Permission[];
  /** Network origins in force. */
  net: string[];
  surface: Surface;
  theme: Theme;
}

export interface NewNote {
  /** Suggested file name / title, without folder. */
  name: string;
  text: string;
}

/** A note of `notes.create` with a target group: the body is written as given and never read as frontmatter. */
export interface NewNoteBody {
  /** 1-200 characters, or null to derive the display title from the body. */
  title: string | null;
  body: string;
}

/** Where a plugin's `storage.*` call goes: the 1.0 store (`vault`, the default) or this device only. */
export type StorageScope = "vault" | "device";

export interface AppendResult {
  status: "ok" | "read-only" | "failed";
  rev?: string;
  /** True when the call repeated an earlier call with the same `key`. */
  repeated?: boolean;
  reason?: string;
}

export interface NetRequest {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

export interface NetResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface ForwardedKey {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

type Empty = Record<string, never>;

/** Requests a plugin sends to the host. */
export interface PluginToHost {
  "plugin.hello": { params: { api: string }; result: HelloResult };
  "notes.snapshot": { params: { cursor?: string; limit?: number }; result: SnapshotPage };
  "notes.subscribe": { params: Empty; result: { rev: string } };
  "notes.unsubscribe": { params: Empty; result: Empty };
  "notes.getText": { params: { id: string }; result: { id: string; rev: string; text: string } };
  "notes.create": {
    params:
      | { notes: NewNote[]; key?: string }
      | { notes: NewNoteBody[]; group: string | null; createGroup?: boolean; key?: string };
    result: { group: string | null; ids: string[]; repeated?: boolean };
  };
  "notes.append": {
    params: { noteId: string; text: string; key?: string };
    result: AppendResult;
  };
  "items.apply": {
    params: { noteId: string; noteRev: string; ops: ItemOp[] };
    result: ApplyResult;
  };
  "storage.get": {
    params: { key: string; scope?: StorageScope };
    result: { value: JsonValue | null };
  };
  "storage.set": { params: { key: string; value: JsonValue; scope?: StorageScope }; result: Empty };
  "storage.delete": { params: { key: string; scope?: StorageScope }; result: Empty };
  "storage.list": { params: { prefix?: string; scope?: StorageScope }; result: { keys: string[] } };
  "editor.subscribe": { params: Empty; result: { typing: boolean; noteId: string | null } };
  "editor.unsubscribe": { params: Empty; result: Empty };
  "ai.submit": {
    params: { skill?: string; prompt?: string; noteIds: string[] };
    result: { outcome: "accepted" | "rejected" | "cancelled" };
  };
  "ledger.head": { params: Empty; result: { head: { seq: number; hash: string } | null } };
  "ledger.anchor": {
    params: { seq: number; hash: string; kind: string; proof: string };
    result: { recorded: true };
  };
  "net.fetch": { params: NetRequest; result: NetResponse };
  "net.socket.open": { params: { url: string; protocols?: string[] }; result: { socket: number } };
  "net.socket.send": { params: { socket: number; data: string | Uint8Array }; result: Empty };
  "net.requestOrigin": { params: { slot: string; origin: string }; result: { origin: string } };
  "net.userOrigin": { params: { slot: string }; result: { origin: string | null } };
  "net.socket.close": {
    params: { socket: number; code?: number; reason?: string };
    result: Empty;
  };
  "ui.openNote": { params: { id: string; fp?: string }; result: Empty };
  "settings.open": { params: Empty; result: Empty };
}

/** Requests the host sends to a plugin. */
export interface HostToPlugin {
  ping: { params: Empty; result: Empty };
  "command.run": { params: { id: string }; result: Empty };
  "import.run": {
    params: { importerId: string; files: { name: string; bytes: Uint8Array }[] };
    result: { notes: NewNote[] };
  };
  "export.run": {
    params: { exporterId: string; notes: { id: string; title: string; text: string }[] };
    result: { files: { name: string; bytes: Uint8Array }[] };
  };
}

/** Events the host sends (no answer). */
export interface HostEvents {
  theme: Theme;
  locale: { locale: string };
  "notes.changed": NotesDelta;
  "editor.activity": { typing: boolean };
  "editor.note": { noteId: string | null };
  visibility: { visible: boolean };
  "net.socket.opened": { socket: number; protocol: string };
  "net.socket.message": { socket: number; data: string | Uint8Array };
  "net.socket.closed": { socket: number; code: number; reason: string; clean: boolean };
}

/** Events a plugin sends (no answer). */
export interface PluginEvents {
  "keys.forward": ForwardedKey;
  "plugin.error": { message: string };
}

// ---------------------------------------------------------------------------------------------
// Method table: permission, API version, rate limit and validation

export interface RateLimit {
  /** Requests allowed at once. */
  burst: number;
  /** Refill per second. */
  perSecond: number;
}

export interface MethodSpec {
  permission: Permission | null;
  since: string;
  rate: RateLimit;
  /** Error message, or null when the params are well formed. */
  check(params: unknown): string | null;
}

type Check = (p: Record<string, unknown>) => string | null;

function obj(allowed: string[], check: Check = () => null): (params: unknown) => string | null {
  return (params) => {
    if (!isPlainObject(params)) return "params must be an object";
    for (const k of Object.keys(params)) if (!allowed.includes(k)) return `unexpected key ${k}`;
    return check(params);
  };
}

function shortText(v: unknown, max: number): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= max && !hasControlChars(v);
}

function isStorageKey(v: unknown): boolean {
  return shortText(v, 256);
}

function scopeProblem(scope: unknown): string | null {
  return scope === undefined || scope === "vault" || scope === "device"
    ? null
    : 'scope must be "vault" or "device"';
}

/** Shape of a group path: `/`-separated, no empty, `.` or `..` part, no backslash. The vault's own rules apply on top. */
function isGroupPath(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length >= 1 &&
    v.length <= 1024 &&
    !hasControlChars(v) &&
    !v.includes("\\") &&
    v.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const SOCKET_PROTOCOL = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
/** Largest `net.socket.send` payload, in bytes. */
export const SOCKET_MAX_SEND = 64 * 1024;
/** Largest incoming socket message, in bytes; a larger one closes the socket with 1009. */
export const SOCKET_MAX_MESSAGE = 1024 * 1024;
/** Open sockets per plugin. */
export const SOCKET_MAX_OPEN = 4;
/** Undelivered incoming messages per socket; more closes the socket with 1008. */
export const SOCKET_MAX_QUEUE = 256;

function isSlotId(v: unknown): v is string {
  return typeof v === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(v);
}

function isSocketId(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= MAX_ID;
}

const FORBIDDEN_HEADERS =
  /^(cookie|cookie2|host|origin|referer|connection|content-length|proxy-.*|sec-.*)$/i;
const NET_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
const FAST: RateLimit = { burst: 100, perSecond: 50 };

export const PLUGIN_METHODS: Readonly<Record<keyof PluginToHost, MethodSpec>> = {
  "plugin.hello": {
    permission: null,
    since: "1.0",
    rate: { burst: 2, perSecond: 0.1 },
    check: obj(["api"], (p) => (typeof p.api === "string" ? null : "api is required")),
  },
  "notes.snapshot": {
    permission: "notes.read",
    since: "1.0",
    rate: { burst: 50, perSecond: 20 },
    check: obj(["cursor", "limit"], (p) => {
      if (p.cursor !== undefined && !shortText(p.cursor, 256)) return "cursor is invalid";
      if (
        p.limit !== undefined &&
        !(
          typeof p.limit === "number" &&
          Number.isInteger(p.limit) &&
          p.limit >= 1 &&
          p.limit <= 5000
        )
      ) {
        return "limit must be 1-5000";
      }
      return null;
    }),
  },
  "notes.subscribe": {
    permission: "notes.read",
    since: "1.0",
    rate: { burst: 5, perSecond: 1 },
    check: obj([]),
  },
  "notes.unsubscribe": {
    permission: "notes.read",
    since: "1.0",
    rate: { burst: 5, perSecond: 1 },
    check: obj([]),
  },
  "notes.getText": {
    permission: "notes.read.text",
    since: "1.0",
    rate: { burst: 50, perSecond: 20 },
    check: obj(["id"], (p) => (isNoteId(p.id) ? null : "id is invalid")),
  },
  "notes.create": {
    permission: "notes.create",
    since: "1.0",
    rate: { burst: 5, perSecond: 0.5 },
    check: obj(["notes", "group", "createGroup", "key"], (p) => {
      if (p.key !== undefined && !isIdempotencyKey(p.key)) return "key is invalid";
      if (!Array.isArray(p.notes) || p.notes.length === 0 || p.notes.length > 1000) {
        return "notes must have 1-1000 entries";
      }
      // `group` present (also null, the vault root) selects the {title, body} form.
      const targeted = "group" in p && p.group !== undefined;
      if (!targeted && p.createGroup !== undefined) return "createGroup needs group";
      // A key makes a call repeatable after a crash; that needs note ids fixed up front, which only the target form has.
      if (!targeted && p.key !== undefined) return "key needs group";
      if (targeted) {
        if (p.group !== null && !isGroupPath(p.group)) return "group is invalid";
        if (p.createGroup !== undefined && typeof p.createGroup !== "boolean")
          return "createGroup must be a boolean";
      }
      for (const n of p.notes) {
        if (targeted) {
          if (!isPlainObject(n) || Object.keys(n).some((k) => k !== "title" && k !== "body")) {
            return "each note is {title, body}";
          }
          if (
            n.title !== null &&
            !(typeof n.title === "string" && n.title.length >= 1 && n.title.length <= 200)
          ) {
            return "title is invalid";
          }
          if (typeof n.title === "string" && hasControlChars(n.title)) return "title is invalid";
          if (typeof n.body !== "string" || n.body.includes("\u0000")) return "body is invalid";
          continue;
        }
        if (!isPlainObject(n) || Object.keys(n).some((k) => k !== "name" && k !== "text")) {
          return "each note is {name, text}";
        }
        if (!shortText(n.name, 200) || /[/\\]/.test(n.name as string)) return "name is invalid";
        if (typeof n.text !== "string") return "text must be a string";
      }
      return null;
    }),
  },
  "notes.append": {
    permission: "notes.append",
    since: "1.1",
    rate: { burst: 10, perSecond: 2 },
    check: obj(["noteId", "text", "key"], (p) => {
      if (!isNoteId(p.noteId)) return "noteId is invalid";
      if (!isAppendText(p.text)) return "text must be 1-262144 characters without NUL";
      return p.key === undefined || isIdempotencyKey(p.key) ? null : "key is invalid";
    }),
  },
  "items.apply": {
    permission: "items.write",
    since: "1.0",
    rate: { burst: 20, perSecond: 10 },
    check: checkApplyParams,
  },
  "storage.get": {
    permission: "storage",
    since: "1.0",
    rate: FAST,
    check: obj(["key", "scope"], (p) =>
      !isStorageKey(p.key) ? "key is invalid" : scopeProblem(p.scope),
    ),
  },
  "storage.set": {
    permission: "storage",
    since: "1.0",
    rate: FAST,
    check: obj(["key", "value", "scope"], (p) => {
      if (!isStorageKey(p.key)) return "key is invalid";
      if (scopeProblem(p.scope)) return scopeProblem(p.scope);
      return "value" in p && isJsonValue(p.value) ? null : "value must be JSON data";
    }),
  },
  "storage.delete": {
    permission: "storage",
    since: "1.0",
    rate: FAST,
    check: obj(["key", "scope"], (p) =>
      !isStorageKey(p.key) ? "key is invalid" : scopeProblem(p.scope),
    ),
  },
  "storage.list": {
    permission: "storage",
    since: "1.0",
    rate: { burst: 20, perSecond: 5 },
    check: obj(["prefix", "scope"], (p) =>
      p.prefix !== undefined && !(typeof p.prefix === "string" && p.prefix.length <= 256)
        ? "prefix is invalid"
        : scopeProblem(p.scope),
    ),
  },
  "editor.subscribe": {
    permission: "editor.activity",
    since: "1.0",
    rate: { burst: 5, perSecond: 1 },
    check: obj([]),
  },
  "editor.unsubscribe": {
    permission: "editor.activity",
    since: "1.0",
    rate: { burst: 5, perSecond: 1 },
    check: obj([]),
  },
  "ai.submit": {
    permission: "ai",
    since: "1.0",
    rate: { burst: 3, perSecond: 0.2 },
    check: obj(["skill", "prompt", "noteIds"], (p) => {
      if ((p.skill === undefined) === (p.prompt === undefined))
        return "give exactly one of skill, prompt";
      if (p.skill !== undefined && !shortText(p.skill, 64)) return "skill is invalid";
      if (p.prompt !== undefined && !(typeof p.prompt === "string" && p.prompt.length <= 20000)) {
        return "prompt is invalid";
      }
      if (!Array.isArray(p.noteIds) || p.noteIds.length > 50 || !p.noteIds.every(isNoteId)) {
        return "noteIds must be at most 50 note ids";
      }
      return null;
    }),
  },
  "ledger.head": {
    permission: "ledger.head",
    since: "1.0",
    rate: { burst: 5, perSecond: 1 },
    check: obj([]),
  },
  "ledger.anchor": {
    permission: "ledger.head",
    since: "1.0",
    rate: { burst: 2, perSecond: 0.05 },
    check: obj(["seq", "hash", "kind", "proof"], (p) => {
      if (!(typeof p.seq === "number" && Number.isSafeInteger(p.seq) && p.seq >= 0))
        return "seq is invalid";
      if (typeof p.hash !== "string" || !/^[0-9a-f]{64}$/.test(p.hash))
        return "hash must be 64 hex";
      if (typeof p.kind !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(p.kind))
        return "kind is invalid";
      if (typeof p.proof !== "string" || p.proof.length > 64 * 1024)
        return "proof is at most 64 KiB";
      return null;
    }),
  },
  "net.fetch": {
    permission: "net",
    since: "1.0",
    rate: { burst: 10, perSecond: 2 },
    check: obj(["url", "method", "headers", "body"], (p) => {
      if (typeof p.url !== "string" || p.url.length > 4096 || !originOf(p.url))
        return "url is invalid";
      if (p.method !== undefined && !NET_METHODS.includes(p.method as string))
        return "method is invalid";
      if (p.headers !== undefined) {
        if (!isPlainObject(p.headers)) return "headers must be an object";
        const entries = Object.entries(p.headers);
        if (entries.length > 50) return "too many headers";
        for (const [k, v] of entries) {
          if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || FORBIDDEN_HEADERS.test(k))
            return `header ${k} is not allowed`;
          if (typeof v !== "string" || v.length > 8192 || hasControlChars(v))
            return `header ${k} is invalid`;
        }
      }
      if (p.body !== undefined && typeof p.body !== "string" && !(p.body instanceof Uint8Array)) {
        return "body must be a string or Uint8Array";
      }
      return null;
    }),
  },
  "net.requestOrigin": {
    permission: "net",
    since: "1.1",
    rate: { burst: 3, perSecond: 0.1 },
    check: obj(["slot", "origin"], (p) => {
      if (!isSlotId(p.slot)) return "slot is invalid";
      return typeof p.origin === "string" && p.origin.length <= 300 ? null : "origin is invalid";
    }),
  },
  "net.userOrigin": {
    permission: "net",
    since: "1.1",
    rate: { burst: 10, perSecond: 2 },
    check: obj(["slot"], (p) => (isSlotId(p.slot) ? null : "slot is invalid")),
  },
  "net.socket.open": {
    permission: "net",
    since: "1.1",
    rate: { burst: 3, perSecond: 0.2 },
    check: obj(["url", "protocols"], (p) => {
      if (typeof p.url !== "string" || !socketOrigin(p.url)) return "url is invalid";
      if (p.protocols !== undefined) {
        if (!Array.isArray(p.protocols) || p.protocols.length > 5) return "protocols are invalid";
        if (!p.protocols.every((x) => typeof x === "string" && SOCKET_PROTOCOL.test(x)))
          return "protocols are invalid";
      }
      return null;
    }),
  },
  "net.socket.send": {
    permission: "net",
    since: "1.1",
    rate: { burst: 20, perSecond: 10 },
    check: obj(["socket", "data"], (p) => {
      if (!isSocketId(p.socket)) return "socket is invalid";
      if (typeof p.data === "string") {
        return p.data.length * 3 > SOCKET_MAX_SEND && utf8Length(p.data) > SOCKET_MAX_SEND
          ? "data is at most 64 KiB"
          : null;
      }
      if (p.data instanceof Uint8Array)
        return p.data.byteLength > SOCKET_MAX_SEND ? "data is at most 64 KiB" : null;
      return "data must be a string or Uint8Array";
    }),
  },
  "net.socket.close": {
    permission: "net",
    since: "1.1",
    rate: { burst: 10, perSecond: 5 },
    check: obj(["socket", "code", "reason"], (p) => {
      if (!isSocketId(p.socket)) return "socket is invalid";
      if (
        p.code !== undefined &&
        !(
          Number.isInteger(p.code) &&
          (p.code === 1000 || ((p.code as number) >= 3000 && (p.code as number) <= 4999))
        )
      ) {
        return "code must be 1000 or 3000-4999";
      }
      if (p.reason !== undefined && !(typeof p.reason === "string" && utf8Length(p.reason) <= 123))
        return "reason is at most 123 bytes";
      return null;
    }),
  },
  "ui.openNote": {
    permission: null,
    since: "1.0",
    rate: { burst: 5, perSecond: 1 },
    check: obj(["id", "fp"], (p) => {
      if (!isNoteId(p.id)) return "id is invalid";
      return p.fp === undefined || shortText(p.fp, 128) ? null : "fp is invalid";
    }),
  },
  "settings.open": {
    permission: null,
    since: "1.2",
    rate: { burst: 3, perSecond: 1 },
    check: obj([]),
  },
};

export interface EventSpec {
  since: string;
  rate: RateLimit;
  check(data: unknown): string | null;
}

export const PLUGIN_EVENTS: Readonly<Record<keyof PluginEvents, EventSpec>> = {
  "keys.forward": {
    since: "1.0",
    rate: { burst: 30, perSecond: 20 },
    check: obj(["key", "code", "ctrlKey", "altKey", "shiftKey", "metaKey"], (p) => {
      if (!shortText(p.key, 32) || !(typeof p.code === "string" && p.code.length <= 32))
        return "bad key";
      const mods = [p.ctrlKey, p.altKey, p.shiftKey, p.metaKey];
      if (!mods.every((m) => typeof m === "boolean")) return "modifiers must be booleans";
      // Only shortcuts are forwarded: a modifier other than Shift, or Escape / function keys.
      const plain = !p.ctrlKey && !p.altKey && !p.metaKey;
      if (plain && p.key !== "Escape" && !/^F([1-9]|1[0-2])$/.test(p.key as string)) {
        return "only shortcuts are forwarded";
      }
      return null;
    }),
  },
  "plugin.error": {
    since: "1.0",
    rate: { burst: 10, perSecond: 1 },
    check: obj(["message"], (p) => (typeof p.message === "string" ? null : "message is required")),
  },
};

function isNewNotes(v: unknown): boolean {
  return PLUGIN_METHODS["notes.create"].check({ notes: v }) === null;
}

/** Checks the result a plugin returns for a host request (plugin output is untrusted). */
export const HOST_REQUEST_RESULTS: Readonly<
  Record<keyof HostToPlugin, (result: unknown) => string | null>
> = {
  ping: obj([]),
  "command.run": obj([]),
  "import.run": obj(["notes"], (p) =>
    Array.isArray(p.notes) && (p.notes.length === 0 || isNewNotes(p.notes))
      ? null
      : "notes are invalid",
  ),
  "export.run": obj(["files"], (p) => {
    if (!Array.isArray(p.files) || p.files.length === 0 || p.files.length > 1000) {
      return "files must have 1-1000 entries";
    }
    for (const f of p.files) {
      if (!isPlainObject(f) || !shortText(f.name, 200) || /[/\\]/.test(f.name as string)) {
        return "file name is invalid";
      }
      if (!(f.bytes instanceof Uint8Array)) return "bytes must be a Uint8Array";
    }
    return null;
  }),
};

export interface RequestContext {
  /** Permissions in force for this plugin. */
  permissions: ReadonlySet<Permission>;
  /** API version of the host. */
  hostApi?: string;
}

/**
 * Host-side gate for one plugin request, in this order: known method available in the host API
 * (`unsupported`), permission (`permission`), params (`invalid`). Rate limits are separate
 * (`RateLimiter`).
 */
export function checkPluginRequest(
  method: string,
  params: unknown,
  ctx: RequestContext,
): { ok: true; spec: MethodSpec } | { ok: false; error: RpcError } {
  const spec = (PLUGIN_METHODS as Partial<Record<string, MethodSpec>>)[method];
  if (!spec || !isAvailableIn(spec.since, ctx.hostApi ?? PLUGIN_API)) {
    return { ok: false, error: { code: "unsupported", message: method } };
  }
  if (spec.permission && !ctx.permissions.has(spec.permission)) {
    return { ok: false, error: { code: "permission", message: spec.permission } };
  }
  const problem = spec.check(params);
  if (problem) return { ok: false, error: { code: "invalid", message: problem } };
  return { ok: true, spec };
}

/** Host-side gate for one plugin event; unknown events are dropped by the caller. */
export function checkPluginEvent(event: string, data: unknown): RpcError | null {
  const spec = (PLUGIN_EVENTS as Partial<Record<string, EventSpec>>)[event];
  if (!spec) return { code: "unsupported", message: event };
  const problem = spec.check(data);
  return problem ? { code: "invalid", message: problem } : null;
}

/** Token buckets per method or event name. `now` is in milliseconds. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Takes one token; false means the request must be answered with `rate-limited`. */
  take(name: string, limit: RateLimit): boolean {
    const t = this.now();
    const b = this.buckets.get(name) ?? { tokens: limit.burst, at: t };
    const tokens = Math.min(limit.burst, b.tokens + ((t - b.at) / 1000) * limit.perSecond);
    if (tokens < 1) {
      this.buckets.set(name, { tokens, at: t });
      return false;
    }
    this.buckets.set(name, { tokens: tokens - 1, at: t });
    return true;
  }
}

/** Permissions the host reports in `plugin.hello`, filtered to known names (defensive). */
export function permissionList(set: ReadonlySet<string>): Permission[] {
  return [...set].filter(isPermission);
}
