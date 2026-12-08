// The golden frames in fixtures/sidecar/golden (one NDJSON file per frame kind, cut from a real session over
// a vault with Korean names). Every line must decode into the typed frame and encode back to the exact same
// bytes. The Rust side runs the same files (crates/postapad-sidecar/tests/golden.rs).

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STORAGE_ERROR_CODES } from "@postapad/core";
import {
  CANCELLABLE_METHODS,
  RENDERER_METHODS,
  SIDECAR_API,
  decodeRequestLine,
  decodeSidecarFrame,
  encodeRequest,
  type ErrorDetail,
  type HostFrame,
  type HostMethodName,
  type ProtocolErrorCode,
  type SidecarFrame,
  type WireEvent,
} from "../src/index";

const dir = fileURLToPath(new URL("../../../fixtures/sidecar/golden", import.meta.url));

function lines(name: string): string[] {
  const text = readFileSync(join(dir, name), "utf8");
  expect(text.endsWith("\n"), `${name}: final newline`).toBe(true);
  expect(text.includes("\r"), `${name}: carriage return`).toBe(false);
  return text.slice(0, -1).split("\n");
}

interface Vocabulary {
  sidecarApi: number;
  sidecarFrameTags: string[];
  hostFrameTags: string[];
  linkStates: string[];
  vaultStates: string[];
  watcherStates: string[];
  errorCodes: string[];
  errorDetails: string[];
  events: Record<string, string[]>;
  methods: string[];
  hostMethods: string[];
  cancellableMethods: string[];
}
const vocab = JSON.parse(readFileSync(join(dir, "vocabulary.json"), "utf8")) as Vocabulary;

// Exhaustive over the TypeScript unions: adding a member to a type without adding it here fails typecheck,
// and the runtime comparison below fails when the vocabulary (and so the Rust side) differs.
const PROTOCOL_CODES: Record<ProtocolErrorCode, true> = {
  "bad-frame": true,
  "bad-params": true,
  "too-large": true,
  "unknown-method": true,
  "not-ready": true,
  cancelled: true,
  internal: true,
};
const DETAILS: Record<ErrorDetail, true> = {
  locked: true,
  "disk-full": true,
  permission: true,
  "vault-missing": true,
  "name-too-long": true,
  "path-too-long": true,
  "note-too-large": true,
  busy: true,
  "outcome-unknown": true,
  "sidecar-exited": true,
  io: true,
};
type ChangesOf<K extends WireEvent["kind"]> =
  Extract<WireEvent, { kind: K }> extends { change: infer C extends string } ? C : never;
const EVENTS: { [K in WireEvent["kind"]]: Record<ChangesOf<K>, true> } = {
  note: { created: true, updated: true, moved: true, trashed: true, restored: true, purged: true },
  group: { created: true, deleted: true, renamed: true },
  blob: { put: true, trashed: true, restored: true },
  "vault-file": { written: true },
  revision: { saved: true, pruned: true },
  reset: {},
  foreign: { changed: true },
};
const HOST_METHODS: Record<HostMethodName, true> = {
  $hello: true,
  $open: true,
  $close: true,
  $cancel: true,
  $ping: true,
  $locate: true,
  $resolve: true,
  $serve: true,
};
const TAGS: Record<SidecarFrame["t"], true> = {
  res: true,
  evt: true,
  progress: true,
  opening: true,
  status: true,
};
const LINK_STATES: Record<HostFrame["state"], true> = { up: true, down: true, dead: true };
type StatusFrame = Extract<SidecarFrame, { t: "status" }>;
const VAULT_STATES: Record<StatusFrame["vault"], true> = {
  ok: true,
  missing: true,
  "read-only": true,
};
const WATCHER_STATES: Record<StatusFrame["watcher"], true> = {
  ok: true,
  degraded: true,
  off: true,
};

const sorted = (xs: readonly string[]) => [...xs].sort();

describe("golden vocabulary", () => {
  it("lists exactly the files the tests know", () => {
    expect(readdirSync(dir).sort()).toEqual([
      "error.ndjson",
      "event.ndjson",
      "host-error.ndjson",
      "link.ndjson",
      "opening.ndjson",
      "progress.ndjson",
      "request.ndjson",
      "response.ndjson",
      "status.ndjson",
      "vocabulary.json",
    ]);
  });

  it("matches the TypeScript protocol types", () => {
    expect(vocab.sidecarApi).toBe(SIDECAR_API);
    expect(vocab.errorCodes).toEqual([...STORAGE_ERROR_CODES, ...Object.keys(PROTOCOL_CODES)]);
    expect(sorted(vocab.errorDetails)).toEqual(sorted(Object.keys(DETAILS)));
    expect(sorted(Object.keys(vocab.events))).toEqual(sorted(Object.keys(EVENTS)));
    for (const [kind, changes] of Object.entries(EVENTS)) {
      expect(sorted(vocab.events[kind] ?? []), kind).toEqual(sorted(Object.keys(changes)));
    }
    expect(vocab.methods).toEqual(RENDERER_METHODS);
    expect(vocab.hostMethods).toEqual(Object.keys(HOST_METHODS));
    expect(vocab.cancellableMethods).toEqual(CANCELLABLE_METHODS);
    expect(sorted(vocab.sidecarFrameTags)).toEqual(sorted(Object.keys(TAGS)));
    expect(vocab.linkStates).toEqual(Object.keys(LINK_STATES));
    expect(vocab.vaultStates).toEqual(Object.keys(VAULT_STATES));
    expect(vocab.watcherStates).toEqual(Object.keys(WATCHER_STATES));
  });
});

describe("golden requests", () => {
  const requests = lines("request.ndjson");
  it.each(requests)("%s decodes and encodes back to the same bytes", (line) => {
    const decoded = decodeRequestLine(line);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(encodeRequest(decoded.frame)).toBe(`${line}\n`);
  });
  it("covers every method", () => {
    const seen = new Set(requests.map((l) => (JSON.parse(l) as { method: string }).method));
    for (const m of [...vocab.methods, ...vocab.hostMethods]) expect(seen.has(m), m).toBe(true);
  });
});

function sidecarFrames(name: string, tag: string): SidecarFrame[] {
  return lines(name).map((line) => {
    const frame = decodeSidecarFrame(line);
    expect(frame, line).not.toBeNull();
    expect(frame?.t, line).toBe(tag);
    expect(JSON.stringify(frame)).toBe(line);
    return frame!;
  });
}

function checkError(frame: SidecarFrame): void {
  if (frame.t !== "res" || frame.ok) throw new Error("not an error frame");
  expect(vocab.errorCodes).toContain(frame.error.code);
  if (frame.error.detail !== undefined) expect(vocab.errorDetails).toContain(frame.error.detail);
  if (frame.conn === null) expect(["bad-frame", "too-large"]).toContain(frame.error.code);
  if (frame.id === null) expect(frame.conn).toBeNull();
}

describe("golden sidecar frames", () => {
  it("responses answer a golden request of the same id and connection", () => {
    const requests = new Map(
      lines("request.ndjson").map((l) => {
        const r = JSON.parse(l) as { id: number; conn: number };
        return [r.id, r.conn];
      }),
    );
    for (const f of sidecarFrames("response.ndjson", "res")) {
      if (f.t !== "res" || !f.ok) throw new Error("not a success frame");
      expect(requests.get(f.id)).toBe(f.conn);
    }
  });

  it("errors use the shared codes and details", () => {
    for (const f of sidecarFrames("error.ndjson", "res")) checkError(f);
    for (const f of sidecarFrames("host-error.ndjson", "res")) checkError(f);
  });

  it("events use the shared kinds and changes", () => {
    const kinds = new Set<string>();
    for (const f of sidecarFrames("event.ndjson", "evt")) {
      if (f.t !== "evt") throw new Error("not an event");
      const e = f.event as { kind: string; change?: string };
      if (e.change !== undefined) expect(vocab.events[e.kind]).toContain(e.change);
      else expect(e.kind).toBe("reset");
      kinds.add(e.kind);
    }
    expect(sorted([...kinds])).toEqual(sorted(Object.keys(vocab.events)));
  });

  it("progress, opening and status frames round-trip", () => {
    for (const f of sidecarFrames("progress.ndjson", "progress")) {
      if (f.t === "progress") expect(f.handled).toBeLessThanOrEqual(f.total);
    }
    const opening = sidecarFrames("opening.ndjson", "opening");
    expect(opening.some((f) => f.t === "opening" && f.total === 0)).toBe(true);
    sidecarFrames("status.ndjson", "status");
  });

  it("link frames are host frames, not sidecar frames", () => {
    for (const line of lines("link.ndjson")) {
      expect(decodeSidecarFrame(line)).toBeNull();
      const f = JSON.parse(line) as HostFrame;
      expect(vocab.hostFrameTags).toContain(f.t);
      expect(vocab.linkStates).toContain(f.state);
      expect(Number.isSafeInteger(f.epoch)).toBe(true);
    }
  });
});

describe("decoders agree with the sidecar", () => {
  it("treats a missing params as an empty object", () => {
    const d = decodeRequestLine(`{"id":3,"conn":0,"method":"$ping"}`);
    expect(d.ok && d.frame.params).toEqual({});
  });

  it("checks host-method params like the sidecar", () => {
    const bad = [
      `{"id":1,"conn":0,"method":"$open","params":{"conn":0}}`,
      `{"id":1,"conn":0,"method":"$open","params":{"conn":2147483648}}`,
      `{"id":1,"conn":0,"method":"$close","params":{}}`,
      `{"id":1,"conn":0,"method":"$cancel","params":{"conn":1,"id":0}}`,
      `{"id":1,"conn":0,"method":"$ping","params":{"x":1}}`,
      `{"id":1,"conn":0,"method":"$hello","params":{"client":"c","accept":{"min":1}}}`,
      `{"id":1,"conn":0,"method":"$locate","params":{"id":5}}`,
      `{"id":1,"conn":0,"method":"$resolve","params":{}}`,
    ];
    for (const line of bad)
      expect(decodeRequestLine(line), line).toEqual({ ok: false, code: "bad-params", id: 1 });
  });

  it("rejects retention numbers the sidecar cannot read", () => {
    const line = (cap: number) =>
      `{"id":1,"conn":1,"method":"saveRevision","params":{"noteId":"01JFD3Q8ZK7W2N5V9XGMRT4B6C","retention":{"keepAllDays":7,"dailyDays":90,"cap":${String(cap)}}}}`;
    expect(decodeRequestLine(line(200)).ok).toBe(true);
    expect(decodeRequestLine(line(1.5))).toEqual({ ok: false, code: "bad-params", id: 1 });
  });

  it("rejects sidecar frames the Rust types reject", () => {
    for (const line of [
      `{"t":"status","vault":"gone","watcher":"ok"}`,
      `{"t":"evt","cause":0,"event":{"kind":"surprise"}}`,
      `{"t":"evt","cause":1,"event":{"kind":"note","change":"updated"}}`,
      `{"t":"evt","cause":1,"event":{"kind":"revision","change":"saved","noteId":"x","revisionIds":[1]}}`,
      `{"t":"res","id":1,"conn":1,"ok":false,"error":{"code":"conflict","message":"m","currentRev":5}}`,
    ]) {
      expect(decodeSidecarFrame(line), line).toBeNull();
    }
  });
});
