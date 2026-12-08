// Runs one fixtures/sync/scenarios/*.json case against the TypeScript document model (contract:
// fixtures/sync/README.md). Returns failure messages instead of throwing so a case reports every mismatch.

import * as Y from "yjs";
import {
  type HubOutput,
  type Mode,
  type Role,
  NoteHub,
  ORIGIN,
  SYNC_MESSAGE,
  bodyOf,
  encodeFrame,
  checkGuestUpdate,
  createLineageDoc,
  fmOf,
  materialize,
  newNoteDoc,
  readLineage,
  rebase,
  setPrefix,
} from "../src/index";

export interface Step {
  readonly op: string;
  readonly [field: string]: unknown;
}

export interface Scenario {
  readonly format: number;
  readonly id: string;
  readonly description: string;
  readonly needs?: readonly string[];
  readonly steps: readonly Step[];
}

/** Ops the document-level runner understands; hub-policy ops need the hub (`needs: ["hub"]`). */
export const DOC_OPS = new Set([
  "create",
  "replica",
  "sync",
  "insert",
  "delete",
  "setFm",
  "deleteFm",
  "setMeta",
  "setPrefix",
  "external",
  "expect",
  "expectLineage",
  "expectConverged",
]);

/** Ops that need the hub (`needs: ["hub"]`). */
export const HUB_OPS = new Set([
  "policy",
  "setMode",
  "role",
  "send",
  "rateWindow",
  "disconnect",
  "takeoverRequest",
  "takeoverAnswer",
  "takeoverCancel",
]);

const ROLES: readonly string[] = ["owner", "editor", "viewer"];

const roleOf = (v: unknown): Role => {
  if (typeof v !== "string" || !ROLES.includes(v)) throw new Error(`unknown role ${String(v)}`);
  return v as Role;
};

/** The y-protocols message type of a `sync` or `send` step into the hub (`update` by default). */
const yTypeOf = (s: Step): 0 | 1 | 2 => {
  if (s.type === undefined || s.type === "update") return SYNC_MESSAGE.update;
  if (s.type === "step1") return SYNC_MESSAGE.step1;
  if (s.type === "step2") return SYNC_MESSAGE.step2;
  throw new Error(`unknown y message type ${JSON.stringify(s.type)}`);
};

/** JSON with object keys sorted, so messages compare regardless of key order. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    typeof x === "object" && x !== null && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );

const str = (s: Step, k: string): string => {
  const v = s[k];
  if (typeof v !== "string") throw new Error(`${s.op}: field ${k} is not a string`);
  return v;
};
const num = (s: Step, k: string): number => {
  const v = s[k];
  if (typeof v !== "number") throw new Error(`${s.op}: field ${k} is not a number`);
  return v;
};

export interface RunOptions {
  /**
   * Run the hub through `NoteHub` (frames in, refusals out) instead of the document-level checks, and run the
   * hub-only ops. Needed for scenarios with `needs: ["hub"]`.
   */
  readonly hub?: boolean;
  /** Called after each step marked `forged` with the update the replica would send to the hub. */
  readonly onForged?: (index: number, update: Uint8Array) => void;
}

export function runScenario(sc: Scenario, options: RunOptions = {}): string[] {
  const failures: string[] = [];
  const docs = new Map<string, Y.Doc>();
  let hub: NoteHub | null = null;
  const get = (name: string): Y.Doc => {
    const d = docs.get(name);
    if (!d) throw new Error(`unknown replica ${name}`);
    return d;
  };
  const needHub = (at: string): NoteHub => {
    if (!hub) throw new Error(`${at}: needs the hub runner`);
    return hub;
  };
  /** The replica whose client id is `peer` (the runner's peer ids are client ids). */
  const nameOf = (peer: number): string => {
    for (const [n, d] of docs) if (n !== "hub" && d.clientID === peer) return n;
    return `#${String(peer)}`;
  };
  /** Compares the `policy` messages of `out` with the step's `sends`, when it has one. */
  const checkSends = (at: string, s: Step, out: HubOutput): void => {
    if (s.sends === undefined) return;
    const got = out.send.flatMap((o) =>
      o.channel === "policy"
        ? [
            {
              to: typeof o.to === "object" && "peer" in o.to ? nameOf(o.to.peer) : o.to,
              message: o.message,
            },
          ]
        : [],
    );
    if (canonical(got) !== canonical(s.sends)) failures.push(`${at}: sent ${JSON.stringify(got)}`);
  };
  sc.steps.forEach((s, i) => {
    const at = `step ${i} (${s.op})`;
    switch (s.op) {
      case "create": {
        const info = {
          noteId: str(s, "noteId"),
          lineage: str(s, "lineage"),
          epoch: num(s, "epoch"),
        };
        if (options.hub) {
          const max = s.maxUpdatesPerWindow;
          const maxRequests = s.maxRequestsPerWindow;
          hub = NoteHub.open(str(s, "file"), info, {
            host: { deviceId: "host", name: "Host" },
            clientId: num(s, "clientId"),
            limits: {
              ...(typeof max === "number" ? { maxUpdatesPerWindow: max } : {}),
              ...(typeof maxRequests === "number" ? { maxRequestsPerWindow: maxRequests } : {}),
            },
          });
          docs.set(str(s, "replica"), hub.ydoc);
        } else {
          docs.set(str(s, "replica"), createLineageDoc(str(s, "file"), info, num(s, "clientId")));
        }
        break;
      }
      case "replica": {
        const name = str(s, "replica");
        const clientId = num(s, "clientId");
        docs.set(name, newNoteDoc(clientId));
        if (hub) {
          hub.connect(clientId, { deviceId: `device-${name}`, name }, roleOf(s.role ?? "editor"));
          hub.handleFrame(
            clientId,
            encodeFrame({ kind: "subscribe", noteId: hub.noteId, lineage: "", epoch: 0 }),
          );
        }
        break;
      }
      case "sync": {
        const from = str(s, "from");
        const to = str(s, "to");
        if (from !== "hub" && to !== "hub")
          throw new Error(`${at}: guests never sync with each other`);
        const update = Y.encodeStateAsUpdate(get(from), Y.encodeStateVector(get(to)));
        const expected = s.refused;
        if (to === "hub" && hub) {
          const out = hub.handleFrame(
            get(from).clientID,
            encodeFrame({
              kind: "y",
              noteId: hub.noteId,
              type: yTypeOf(s),
              payload: update,
            }),
          );
          if (out.refused !== expected) {
            failures.push(`${at}: refusal ${String(out.refused)}, expected ${String(expected)}`);
          }
          break;
        }
        if (to === "hub") {
          const check = checkGuestUpdate(get(to), update);
          const got = check.ok ? undefined : check.reason;
          if (got !== expected)
            failures.push(`${at}: refusal ${String(got)}, expected ${String(expected)}`);
          if (!check.ok) break;
        }
        Y.applyUpdate(get(to), update, ORIGIN.remote);
        break;
      }
      case "insert": {
        const d = get(str(s, "replica"));
        d.transact(() => bodyOf(d).insert(num(s, "index"), str(s, "text")), ORIGIN.local);
        break;
      }
      case "delete": {
        const d = get(str(s, "replica"));
        d.transact(() => bodyOf(d).delete(num(s, "index"), num(s, "length")), ORIGIN.local);
        break;
      }
      case "setFm": {
        const d = get(str(s, "replica"));
        d.transact(() => fmOf(d).set(str(s, "key"), str(s, "raw")), ORIGIN.local);
        break;
      }
      case "deleteFm": {
        const d = get(str(s, "replica"));
        d.transact(() => fmOf(d).delete(str(s, "key")), ORIGIN.local);
        break;
      }
      case "setMeta": {
        const d = get(str(s, "replica"));
        d.transact(() => d.getMap("meta").set(str(s, "key"), str(s, "value")), ORIGIN.local);
        break;
      }
      case "setPrefix": {
        const ok = setPrefix(get(str(s, "replica")), str(s, "prefix"));
        if (ok !== s.ok) failures.push(`${at}: setPrefix returned ${String(ok)}`);
        break;
      }
      case "external": {
        const r = rebase(get(str(s, "replica")), str(s, "file"));
        if (r.kind !== s.result)
          failures.push(`${at}: rebase ${r.kind}, expected ${String(s.result)}`);
        break;
      }
      case "send": {
        const h = needHub(at);
        const out = h.handleFrame(
          get(str(s, "from")).clientID,
          encodeFrame({
            kind: "y",
            noteId: h.noteId,
            type: yTypeOf(s),
            payload: new Uint8Array(Buffer.from(str(s, "update"), "base64")),
          }),
        );
        if (out.refused !== s.refused) {
          failures.push(`${at}: refusal ${String(out.refused)}, expected ${String(s.refused)}`);
        }
        break;
      }
      case "role":
        checkSends(at, s, needHub(at).setRole(get(str(s, "replica")).clientID, roleOf(s.role)));
        break;
      case "rateWindow":
        needHub(at).endRateWindow();
        break;
      case "setMode":
        checkSends(at, s, needHub(at).setMode(str(s, "mode") as Mode));
        break;
      case "disconnect":
        checkSends(at, s, needHub(at).disconnect(get(str(s, "replica")).clientID));
        break;
      case "takeoverRequest":
        checkSends(
          at,
          s,
          needHub(at).takeoverRequest(get(str(s, "replica")).clientID, str(s, "requestId")),
        );
        break;
      case "takeoverAnswer": {
        if (typeof s.accept !== "boolean") throw new Error(`${at}: accept is not a boolean`);
        const out = needHub(at).takeoverAnswer(
          get(str(s, "replica")).clientID,
          str(s, "requestId"),
          s.accept,
        );
        checkSends(at, s, out);
        break;
      }
      case "takeoverCancel":
        checkSends(
          at,
          s,
          needHub(at).takeoverCancel(get(str(s, "replica")).clientID, str(s, "requestId")),
        );
        break;
      case "policy": {
        if (!hub) throw new Error(`${at}: needs the hub runner`);
        hub.setMode(s.mode as "co-edit" | "exclusive" | "view");
        hub.setBlocked(s.blocked === true);
        break;
      }
      case "expect": {
        const text = materialize(get(str(s, "replica")));
        const oneOf = s.oneOf;
        const ok = Array.isArray(oneOf) ? oneOf.includes(text) : text === str(s, "text");
        if (!ok) failures.push(`${at}: ${str(s, "replica")} materialized ${JSON.stringify(text)}`);
        break;
      }
      case "expectLineage": {
        const got = readLineage(get(str(s, "replica")));
        const want = {
          noteId: str(s, "noteId"),
          lineage: str(s, "lineage"),
          epoch: num(s, "epoch"),
        };
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          failures.push(`${at}: lineage ${JSON.stringify(got)}`);
        }
        break;
      }
      case "expectConverged": {
        const texts = new Set([...docs.values()].map((d) => materialize(d)));
        if (texts.size !== 1)
          failures.push(`${at}: replicas differ: ${JSON.stringify([...texts])}`);
        break;
      }
      default:
        throw new Error(`${at}: op not supported by the document runner`);
    }
    if (s.forged === true && options.onForged) {
      const d = get(str(s, "replica"));
      options.onForged(i, Y.encodeStateAsUpdate(d, Y.encodeStateVector(get("hub"))));
    }
  });
  return failures;
}
