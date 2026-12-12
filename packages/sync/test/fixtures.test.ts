// Runs the language-neutral live sync corpus (fixtures/sync/, contract in fixtures/sync/README.md and
// docs/SYNC.md). The Rust hub runs the same files.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  SYNC_MESSAGE,
  bodyOf,
  encodeFrame as encodeSyncFrame,
  createLineageDoc,
  fallbackMerge,
  fmForPrefix,
  fmOfPrefix,
  isValidFmRaw,
  materialize,
  materializeText,
  newNoteDoc,
  NoteHub,
  resumeDiskText,
  prefix0Of,
  readFm,
  rebase,
  splitPrefix,
} from "../src/index";
import { DOC_OPS, HUB_OPS, runScenario, type Scenario } from "./scenario-runner";

const root = new URL("../../../fixtures/sync/", import.meta.url);
const load = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(name, root)), "utf8"));
const obj = (m: ReadonlyMap<string, string> | null): Record<string, string> | null =>
  m === null ? null : Object.fromEntries(m);

const LINEAGE = {
  noteId: "01JF0000000000000000000001",
  lineage: "01JF00000000000000000000A1",
  epoch: 1,
};

interface MaterializeCorpus {
  roundTrip: {
    id: string;
    file: string;
    prefix: string;
    body: string;
    fm: Record<string, string> | null;
  }[];
  prefix: {
    id: string;
    prefix0: string;
    fm: Record<string, string>;
    body: string;
    expected: string;
  }[];
  forPrefix: { id: string; prefix0: string; prefix: string; fm: Record<string, string> | null }[];
  validRaw: { id: string; key: string; raw: string; valid: boolean }[];
}

describe("fixtures/sync/materialize.json", () => {
  const c = load("materialize.json") as MaterializeCorpus;

  it.each(c.roundTrip.map((x) => [x.id, x] as const))("roundTrip/%s", (_id, x) => {
    expect(splitPrefix(x.file)).toEqual({ prefix: x.prefix, body: x.body });
    expect(obj(fmOfPrefix(x.prefix))).toEqual(x.fm);
    const doc = createLineageDoc(x.file, LINEAGE, 1);
    expect(prefix0Of(doc)).toBe(x.prefix);
    expect(obj(readFm(doc))).toEqual(x.fm ?? {});
    expect(materialize(doc)).toBe(x.file);
  });

  it.each(c.prefix.map((x) => [x.id, x] as const))("prefix/%s", (_id, x) => {
    expect(materializeText(x.prefix0, new Map(Object.entries(x.fm)), x.body)).toBe(x.expected);
  });

  it.each(c.forPrefix.map((x) => [x.id, x] as const))("forPrefix/%s", (_id, x) => {
    expect(obj(fmForPrefix(x.prefix0, x.prefix))).toEqual(x.fm);
  });

  it.each(c.validRaw.map((x) => [x.id, x] as const))("validRaw/%s", (_id, x) => {
    expect(isValidFmRaw(x.key, x.raw)).toBe(x.valid);
  });
});

describe("fixtures/sync/rebase.json", () => {
  const c = load("rebase.json") as {
    cases: { id: string; file: string; external: string; result: string }[];
  };
  it.each(c.cases.map((x) => [x.id, x] as const))("%s", (_id, x) => {
    const doc = createLineageDoc(x.file, LINEAGE, 1);
    expect(rebase(doc, x.external).kind).toBe(x.result);
    expect(materialize(doc)).toBe(x.result === "new-lineage" ? x.file : x.external);
  });
});

describe("fixtures/sync/fallback.json", () => {
  const c = load("fallback.json") as {
    cases: {
      id: string;
      base: string;
      local: string;
      remote: string;
      result: string;
      text?: string;
      reason?: string;
    }[];
  };
  it.each(c.cases.map((x) => [x.id, x] as const))("%s", (_id, x) => {
    const r = fallbackMerge(x);
    expect(r.kind).toBe(x.result);
    if (r.kind === "clean") expect(r.text).toBe(x.text);
    if (r.kind === "conflict") expect(r.reason).toBe(x.reason);
  });
});

interface HostileCorpus {
  file: string;
  cases: {
    id: string;
    target: "update" | "step1";
    parts: { hex: string; times?: number }[];
    refused: string | null;
    maxRefs?: number;
    maxRefWork?: number;
  }[];
}

describe("fixtures/sync/hostile-updates.json", () => {
  const c = load("hostile-updates.json") as HostileCorpus;
  const info = {
    noteId: "01JF0000000000000000000001",
    lineage: "01JF00000000000000000000A1",
    epoch: 1,
  };

  it.each(c.cases.map((x) => [x.id, x] as const))("%s", (_id, x) => {
    const bytes = Buffer.concat(
      x.parts.flatMap((p) => {
        const one = Buffer.from(p.hex.replace(/\s+/g, ""), "hex");
        return Array.from({ length: p.times ?? 1 }, () => one);
      }),
    );
    const hub = NoteHub.open(c.file, info, {
      host: { deviceId: "host", name: "Host" },
      clientId: 1,
      limits: {
        ...(x.maxRefs === undefined ? {} : { maxRefs: x.maxRefs }),
        ...(x.maxRefWork === undefined ? {} : { maxRefWork: x.maxRefWork }),
      },
    });
    hub.connect(2, { deviceId: "device-2", name: "g" }, "editor");
    hub.handleFrame(
      2,
      encodeSyncFrame({ kind: "subscribe", noteId: hub.noteId, lineage: "", epoch: 0 }),
    );
    const out = hub.handleFrame(
      2,
      encodeSyncFrame({
        kind: "y",
        noteId: hub.noteId,
        type: x.target === "update" ? SYNC_MESSAGE.update : SYNC_MESSAGE.step1,
        payload: new Uint8Array(bytes),
      }),
    );
    expect(out.refused ?? null).toBe(x.refused);
  });
});

interface RefBudgetEdit {
  at: number;
  delete?: number;
  insert?: string;
  times?: number;
  stride?: number;
}

interface RefBudgetCorpus {
  prefix: string;
  line: string;
  cases: {
    id: string;
    lines: number;
    maxRefs?: number;
    maxRefWork?: number;
    steps: {
      edits?: RefBudgetEdit[];
      deleteRanges?: { client: number; count: number; length: number; gap: number };
      update?: string;
      body?: string;
      refused: string | null;
    }[];
  }[];
}

/** Every edit of `edits`, expanded (`times` edits, each `stride` units after the one before), in order. */
function* refBudgetEdits(
  edits: readonly RefBudgetEdit[],
): Generator<{ at: number; delete: number; insert: string }> {
  for (const e of edits) {
    for (let i = 0; i < (e.times ?? 1); i++) {
      yield { at: e.at + i * (e.stride ?? 0), delete: e.delete ?? 0, insert: e.insert ?? "" };
    }
  }
}

describe("fixtures/sync/ref-budget.json", () => {
  const c = load("ref-budget.json") as RefBudgetCorpus;

  it.each(c.cases.map((x) => [x.id, x] as const))("%s", (_id, x) => {
    let body = c.line.repeat(x.lines);
    const hub = NoteHub.open(c.prefix + body, LINEAGE, {
      host: { deviceId: "host", name: "Host" },
      clientId: 1,
      limits: {
        ...(x.maxRefs === undefined ? {} : { maxRefs: x.maxRefs }),
        ...(x.maxRefWork === undefined ? {} : { maxRefWork: x.maxRefWork }),
      },
    });
    hub.connect(2, { deviceId: "device-2", name: "g" }, "editor");
    hub.handleFrame(
      2,
      encodeSyncFrame({ kind: "subscribe", noteId: hub.noteId, lineage: "", epoch: 0 }),
    );
    const guest = newNoteDoc(102);
    Y.applyUpdate(guest, hub.encodeState());
    x.steps.forEach((step, n) => {
      expect(step.refused === null || n === x.steps.length - 1).toBe(true);
      const edits = step.edits ?? [];
      let payload: Uint8Array;
      if (step.deleteRanges) {
        const r = step.deleteRanges;
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, 0);
        encoding.writeVarUint(e, 1);
        encoding.writeVarUint(e, r.client);
        encoding.writeVarUint(e, r.count);
        for (let i = 0; i < r.count; i++) {
          encoding.writeVarUint(e, i * (r.length + r.gap));
          encoding.writeVarUint(e, r.length);
        }
        payload = encoding.toUint8Array(e);
      } else if (step.update !== undefined) {
        payload = Buffer.from(step.update.replace(/\s+/g, ""), "hex");
      } else {
        const hubVector = Y.encodeStateVector(hub.ydoc);
        guest.transact(() => {
          for (const e of refBudgetEdits(edits)) {
            if (e.delete > 0) bodyOf(guest).delete(e.at, e.delete);
            if (e.insert !== "") bodyOf(guest).insert(e.at, e.insert);
          }
        });
        payload = Y.encodeStateAsUpdate(guest, hubVector);
      }
      const out = hub.handleFrame(
        2,
        encodeSyncFrame({ kind: "y", noteId: hub.noteId, type: SYNC_MESSAGE.update, payload }),
      );
      expect(out.refused ?? null).toBe(step.refused);
      if (step.refused !== null) return;
      if (step.body !== undefined) body = step.body;
      for (const e of refBudgetEdits(edits)) {
        body = body.slice(0, e.at) + e.insert + body.slice(e.at + e.delete);
      }
      expect(hub.text()).toBe(c.prefix + body);
    });
  });
});

describe("fixtures/sync/resume.json", () => {
  const c = load("resume.json") as {
    cases: {
      id: string;
      saved: string;
      state: string;
      file: string;
      result: string;
      text: string;
      unwritten: boolean;
    }[];
  };
  it.each(c.cases.map((x) => [x.id, x] as const))("%s", (_id, x) => {
    const hub = NoteHub.open(x.state, LINEAGE, { host: { deviceId: "host", name: "Host" } });
    const r = hub.resume(x.saved, x.file);
    expect(r.kind).toBe(x.result);
    if (r.kind === "conflict") expect(r.local).toBe(x.state);
    expect(hub.text()).toBe(x.text);
    expect(hub.unwritten()).toBe(x.unwritten);
  });
});

describe("fixtures/sync/scenarios", () => {
  const dir = new URL("scenarios/", root);
  const files = readdirSync(fileURLToPath(dir))
    .filter((f) => f.endsWith(".json"))
    .sort();
  const scenarios = files.map((f) => [f, load(`scenarios/${f}`) as Scenario] as const);

  it("ids match file names and ops are known", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const [f, sc] of scenarios) {
      expect(sc.format).toBe(1);
      expect(`${sc.id}.json`).toBe(f);
      for (const s of sc.steps) expect(DOC_OPS.has(s.op) || HUB_OPS.has(s.op)).toBe(true);
      if (sc.steps.some((s) => HUB_OPS.has(s.op))) expect(sc.needs).toContain("hub");
      for (const s of sc.steps) if (s.forged === true) expect(typeof s.update).toBe("string");
    }
  });

  const docLevel = scenarios.filter(([, sc]) => !(sc.needs ?? []).includes("hub"));
  it.each(docLevel.map(([, sc]) => [sc.id, sc] as const))("%s", (_id, sc) => {
    expect(runScenario(sc)).toEqual([]);
  });

  it("forged updates are the bytes the document runner produces", () => {
    for (const [, sc] of scenarios) {
      if ((sc.needs ?? []).includes("hub")) continue;
      runScenario(sc, {
        onForged: (i, update) => {
          expect(Buffer.from(update).toString("base64")).toBe(sc.steps[i]!.update);
        },
      });
    }
  });
});

interface Frame {
  kind: string;
  noteId: string;
  lineage?: string;
  epoch?: number;
  access?: "read" | "edit";
  reason?: string;
  yHex?: string;
  /** Old lineage state vector bytes (`lineage-changed`), written as a varUint8Array. */
  svHex?: string;
}

const KINDS = ["subscribe", "subscribed", "unsubscribe", "y", "refused", "lineage-changed"];

function encodeFrame(f: Frame): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, KINDS.indexOf(f.kind));
  encoding.writeVarString(e, f.noteId);
  switch (f.kind) {
    case "subscribe":
      encoding.writeVarString(e, f.lineage!);
      encoding.writeVarUint(e, f.epoch!);
      break;
    case "lineage-changed":
      encoding.writeVarString(e, f.lineage!);
      encoding.writeVarUint(e, f.epoch!);
      encoding.writeVarUint8Array(
        e,
        new Uint8Array(f.svHex!.split(" ").map((h) => parseInt(h, 16))),
      );
      break;
    case "subscribed":
      encoding.writeVarString(e, f.lineage!);
      encoding.writeVarUint(e, f.epoch!);
      encoding.writeVarUint(e, f.access === "edit" ? 1 : 0);
      break;
    case "y":
      for (const h of f.yHex!.split(" ")) encoding.writeUint8(e, parseInt(h, 16));
      break;
    case "refused":
      encoding.writeVarString(e, f.reason!);
      break;
  }
  return encoding.toUint8Array(e);
}

describe("fixtures/sync/frames.json", () => {
  const c = load("frames.json") as { frames: { id: string; frame: Frame; hex: string }[] };
  it.each(c.frames.map((x) => [x.id, x] as const))("%s", (_id, x) => {
    const hex = [...encodeFrame(x.frame)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    expect(hex).toBe(x.hex);
  });
});

describe("sync/writing", () => {
  const corpus = load("writing.json") as {
    cases: {
      id: string;
      base: string;
      writing: string | null;
      file: string;
      disk: string;
      outsideEdit: boolean;
    }[];
  };
  for (const c of corpus.cases) {
    it(c.id, () => {
      const disk = resumeDiskText(c.base, c.writing, c.file);
      expect(disk).toBe(c.disk);
      expect(disk !== c.file).toBe(c.outsideEdit);
    });
  }
});
