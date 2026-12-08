// `sync` channel frames (docs/SYNC.md 10.2): lib0 encoding, golden bytes in fixtures/sync/frames.json. A `y` frame
// carries one y-protocols sync message unchanged. Pure TypeScript over lib0.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";

export const FRAME_KIND = {
  subscribe: 0,
  subscribed: 1,
  unsubscribe: 2,
  y: 3,
  refused: 4,
  lineageChanged: 5,
} as const;

/** y-protocols sync message types (inside a `y` frame). */
export const SYNC_MESSAGE = { step1: 0, step2: 1, update: 2 } as const;

export type SyncFrame =
  | {
      readonly kind: "subscribe";
      readonly noteId: string;
      readonly lineage: string;
      readonly epoch: number;
    }
  | {
      readonly kind: "subscribed";
      readonly noteId: string;
      readonly lineage: string;
      readonly epoch: number;
      readonly access: "read" | "edit";
    }
  | { readonly kind: "unsubscribe"; readonly noteId: string }
  | {
      readonly kind: "y";
      readonly noteId: string;
      readonly type: 0 | 1 | 2;
      readonly payload: Uint8Array;
    }
  | { readonly kind: "refused"; readonly noteId: string; readonly reason: string }
  | {
      readonly kind: "lineage-changed";
      readonly noteId: string;
      readonly lineage: string;
      readonly epoch: number;
      /** State vector of the old lineage's final hub state. */
      readonly stateVector: Uint8Array;
    };

export function encodeFrame(f: SyncFrame): Uint8Array {
  const e = encoding.createEncoder();
  switch (f.kind) {
    case "subscribe":
      encoding.writeVarUint(e, FRAME_KIND.subscribe);
      encoding.writeVarString(e, f.noteId);
      encoding.writeVarString(e, f.lineage);
      encoding.writeVarUint(e, f.epoch);
      break;
    case "subscribed":
      encoding.writeVarUint(e, FRAME_KIND.subscribed);
      encoding.writeVarString(e, f.noteId);
      encoding.writeVarString(e, f.lineage);
      encoding.writeVarUint(e, f.epoch);
      encoding.writeVarUint(e, f.access === "edit" ? 1 : 0);
      break;
    case "unsubscribe":
      encoding.writeVarUint(e, FRAME_KIND.unsubscribe);
      encoding.writeVarString(e, f.noteId);
      break;
    case "y":
      encoding.writeVarUint(e, FRAME_KIND.y);
      encoding.writeVarString(e, f.noteId);
      encoding.writeVarUint(e, f.type);
      encoding.writeVarUint8Array(e, f.payload);
      break;
    case "refused":
      encoding.writeVarUint(e, FRAME_KIND.refused);
      encoding.writeVarString(e, f.noteId);
      encoding.writeVarString(e, f.reason);
      break;
    case "lineage-changed":
      encoding.writeVarUint(e, FRAME_KIND.lineageChanged);
      encoding.writeVarString(e, f.noteId);
      encoding.writeVarString(e, f.lineage);
      encoding.writeVarUint(e, f.epoch);
      encoding.writeVarUint8Array(e, f.stateVector);
      break;
  }
  return encoding.toUint8Array(e);
}

/** Decodes one frame; `null` for an unknown kind or bytes that do not parse (hubs refuse those as `malformed`). */
export function decodeFrame(bytes: Uint8Array): SyncFrame | null {
  try {
    const d = decoding.createDecoder(bytes);
    const kind = decoding.readVarUint(d);
    const noteId = decoding.readVarString(d);
    let out: SyncFrame | null = null;
    switch (kind) {
      case FRAME_KIND.subscribe:
        out = {
          kind: "subscribe",
          noteId,
          lineage: decoding.readVarString(d),
          epoch: decoding.readVarUint(d),
        };
        break;
      case FRAME_KIND.subscribed: {
        const lineage = decoding.readVarString(d);
        const epoch = decoding.readVarUint(d);
        out = {
          kind: "subscribed",
          noteId,
          lineage,
          epoch,
          access: decoding.readVarUint(d) === 1 ? "edit" : "read",
        };
        break;
      }
      case FRAME_KIND.unsubscribe:
        out = { kind: "unsubscribe", noteId };
        break;
      case FRAME_KIND.y: {
        const type = decoding.readVarUint(d);
        if (type > 2) return null;
        out = {
          kind: "y",
          noteId,
          type: type as 0 | 1 | 2,
          payload: decoding.readVarUint8Array(d),
        };
        break;
      }
      case FRAME_KIND.refused:
        out = { kind: "refused", noteId, reason: decoding.readVarString(d) };
        break;
      case FRAME_KIND.lineageChanged: {
        const lineage = decoding.readVarString(d);
        const epoch = decoding.readVarUint(d);
        out = {
          kind: "lineage-changed",
          noteId,
          lineage,
          epoch,
          stateVector: decoding.readVarUint8Array(d),
        };
        break;
      }
      default:
        return null;
    }
    return decoding.hasContent(d) ? null : out;
  } catch {
    return null;
  }
}
