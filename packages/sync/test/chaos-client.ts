// A test replica for the chaos suites: one Y.Doc that joins the hub over any byte link, keeps itself in sync
// with the hub's anti-entropy (a new subscribe plus a step 1 on every `resync`), types random text and takes part
// in exclusive-mode takeovers. It never reads a clock: whoever drives it decides when to resync and edit, so a
// seeded driver on a virtual clock replays the exact same run. Shared by the in-process chaos suite and the
// WebSocket driver (scripts/e2e/sync-chaos.mjs).
import * as Y from "yjs";
import {
  ORIGIN,
  SYNC_MESSAGE,
  bodyOf,
  decodeFrame,
  decodePolicyMessage,
  encodeFrame,
  newNoteDoc,
  type PolicyMessage,
} from "../src/index";

/** First byte of every message on the test wire: which channel the rest belongs to. */
export const TAG = { sync: 0, policy: 1 } as const;

/** The part of an L0 link the client needs (a `ChaosLink` and a WebSocket adapter both fit). */
export interface WireLink {
  send(bytes: Uint8Array): void;
  onBytes(listener: (bytes: Uint8Array) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
  close(): void;
}

/** The two random calls the client makes. */
export interface Dice {
  chance(p: number): boolean;
  /** Uniform in the inclusive range [lo, hi]. */
  range(lo: number, hi: number): number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function mux(tag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1);
  out[0] = tag;
  out.set(payload, 1);
  return out;
}

export const policyBytes = (m: PolicyMessage): Uint8Array =>
  mux(TAG.policy, enc.encode(JSON.stringify(m)));

export interface ClientOptions {
  readonly noteId: string;
  /** A Yjs client id nobody used before (a rebuilt replica needs a new one). */
  readonly nextClientId: () => number;
  /** The hub asked this client to hand over the note. */
  readonly onAsk?: (requestId: string) => void;
  /** The hub answered this client's takeover request. */
  readonly onResult?: (requestId: string, granted: boolean) => void;
}

const POLICY_REFUSALS = new Set([
  "role-viewer",
  "policy-view",
  "policy-blocked",
  "policy-exclusive",
]);

const WORDS = ["a", "bc", "def", "ghij", "k\n", " lm", "no ", "pqr\n"];

export class SyncClient {
  doc: Y.Doc;
  /** What the hub last said this client may do. */
  access: "edit" | "read" = "read";
  /** A step 2 from the hub reached the current replica. */
  synced = false;
  /** Times the replica was thrown away after the hub refused a write on policy grounds. */
  rebuilds = 0;
  edits = 0;
  private link: WireLink | null = null;
  private offs: (() => void)[] = [];

  constructor(private readonly opts: ClientOptions) {
    this.doc = this.fresh();
  }

  private fresh(): Y.Doc {
    const doc = newNoteDoc(this.opts.nextClientId());
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN.local) this.sendY(SYNC_MESSAGE.update, update);
    });
    return doc;
  }

  get connected(): boolean {
    return this.link !== null;
  }

  /** Uses `link` from now on and runs the join. */
  attach(link: WireLink): void {
    this.detach();
    this.link = link;
    this.offs.push(
      link.onBytes((b) => {
        this.receive(b);
      }),
      link.onClose(() => {
        if (this.link === link) this.detach();
      }),
    );
    this.resync();
  }

  detach(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.link = null;
  }

  /** Anti-entropy: subscribe again (the hub answers with its step 1 and the policy) and ask for what is missing. */
  resync(): void {
    if (!this.link) return;
    this.sendFrame({ kind: "subscribe", noteId: this.opts.noteId, lineage: "", epoch: 0 });
    this.sendY(SYNC_MESSAGE.step1, Y.encodeStateVector(this.doc));
  }

  /**
   * One random edit of the body. Typed only once the replica has the hub's state and while the hub allows
   * writing, unless `force` (a client with a stale policy view, which the hub must refuse).
   */
  edit(dice: Dice, force = false): boolean {
    if (!this.synced || (this.access !== "edit" && !force)) return false;
    const body = bodyOf(this.doc);
    const len = body.length;
    this.doc.transact(() => {
      if (len > 3 && dice.chance(0.3)) {
        const at = dice.range(0, len - 2);
        body.delete(at, dice.range(1, Math.min(3, len - at)));
      } else {
        body.insert(dice.range(0, len), WORDS[dice.range(0, WORDS.length - 1)]!);
      }
    }, ORIGIN.local);
    this.edits++;
    return true;
  }

  requestTakeover(requestId: string): void {
    this.sendPolicy({ t: "takeover-request", noteId: this.opts.noteId, requestId });
  }

  answerTakeover(requestId: string, accept: boolean): void {
    this.sendPolicy({ t: "takeover-answer", noteId: this.opts.noteId, requestId, accept });
  }

  private sendFrame(f: Parameters<typeof encodeFrame>[0]): void {
    this.link?.send(mux(TAG.sync, encodeFrame(f)));
  }

  private sendY(type: 0 | 1 | 2, payload: Uint8Array): void {
    this.sendFrame({ kind: "y", noteId: this.opts.noteId, type, payload });
  }

  private sendPolicy(m: PolicyMessage): void {
    this.link?.send(policyBytes(m));
  }

  private receive(raw: Uint8Array): void {
    if (raw.length < 1) return;
    const payload = raw.subarray(1);
    try {
      if (raw[0] === TAG.sync) this.onSync(payload);
      else if (raw[0] === TAG.policy) this.onPolicy(dec.decode(payload));
    } catch {
      // A damaged message is as good as a lost one: the next resync repairs it.
    }
  }

  private onSync(bytes: Uint8Array): void {
    const f = decodeFrame(bytes);
    if (f?.noteId !== this.opts.noteId) return;
    switch (f.kind) {
      case "subscribed":
        this.access = f.access;
        break;
      case "y":
        if (f.type === SYNC_MESSAGE.step1) {
          this.sendY(SYNC_MESSAGE.step2, Y.encodeStateAsUpdate(this.doc, f.payload));
        } else {
          Y.applyUpdate(this.doc, f.payload, ORIGIN.remote);
          if (f.type === SYNC_MESSAGE.step2) this.synced = true;
        }
        break;
      case "refused":
        // A write the hub will not take can never be sent again: start over from the hub's state.
        if (POLICY_REFUSALS.has(f.reason)) this.rebuild();
        break;
      default:
        break;
    }
  }

  private onPolicy(text: string): void {
    const m = decodePolicyMessage(text);
    if (m === null) return;
    if (m.t === "state") this.access = m.access;
    else if (m.t === "takeover-ask") this.opts.onAsk?.(m.requestId);
    else if (m.t === "takeover-result") this.opts.onResult?.(m.requestId, m.granted);
  }

  private rebuild(): void {
    this.doc.destroy();
    this.doc = this.fresh();
    this.synced = false;
    this.rebuilds++;
    this.resync();
  }
}
