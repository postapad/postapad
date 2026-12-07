// Dreaming runner and accept/undo against the made-up vault in fixtures/ai/dream/ with a scripted fake provider.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AiError,
  textHash,
  type AiChatRequest,
  type AiChatResult,
  type DreamCandidateNote,
} from "@postapad/core";
import { createJobStore, type JobStore } from "../jobs";
import { acceptDream, undoDream, type DreamAcceptDeps, type DreamStoredNote } from "./accept";
import { executeDream, prepareDream, type DreamRunDeps, type DreamRunOptions } from "./run";
import { createMemoryDreamStore } from "./store";

const vault = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../../../fixtures/ai/dream/vault.json", import.meta.url)),
    "utf8",
  ),
) as {
  now: string;
  labels: string[];
  groups: string[];
  exclude: string[];
  notes: DreamCandidateNote[];
};
const N = (n: number): string => vault.notes[n - 1]!.id;

const MERGE = JSON.stringify({
  action: "merge",
  into: N(1),
  from: N(2),
  evidence: [{ note: N(2), quote: "Spare socks" }],
  why: "Same list.",
});
const NONE = JSON.stringify({ action: "none" });
const ADD_WEB = JSON.stringify({
  action: "add",
  note: N(3),
  after: null,
  text: "A starter kept in the fridge needs feeding only once a week.",
  sources: [
    {
      web: "https://example.org/sourdough",
      quote: "A starter kept in the fridge needs feeding only once a week",
    },
  ],
  why: "Fridge feeding.",
});

interface Seen {
  requests: AiChatRequest[];
}

function setup(
  answer: (req: AiChatRequest, kind: string) => Partial<AiChatResult> & { text: string },
  web: DreamRunDeps["web"] = null,
  settings = { enabled: true, exclude: vault.exclude, maxProposals: 5 },
): { deps: DreamRunDeps; seen: Seen; jobs: JobStore } {
  const seen: Seen = { requests: [] };
  const jobs = createJobStore({
    available: () => true,
    runner: (job) => {
      const req = job.sent!;
      seen.requests.push(req);
      const msg = req.messages[0]!.content;
      const kind = msg.includes("Text similarity:")
        ? "duplicate"
        : msg.includes("Shared terms:")
          ? "related"
          : "other";
      return Promise.resolve({
        model: "m",
        thinking: "",
        stop: "end",
        usage: { inputTokens: 10, outputTokens: 5 },
        ...answer(req, kind),
      });
    },
  });
  const byId = new Map(vault.notes.map((n) => [n.id, n]));
  const deps: DreamRunDeps = {
    settings: () => settings,
    jobs,
    store: createMemoryDreamStore(),
    now: () => Date.parse(vault.now),
    readAll: () => Promise.resolve(vault.notes.filter((n) => !n.trashed)),
    readCurrent: (ids) =>
      Promise.resolve(
        new Map(
          ids.map((id) => {
            const n = byId.get(id);
            return [
              id,
              n && !n.trashed ? { id: n.id, title: n.title, group: n.group, body: n.body } : null,
            ] as const;
          }),
        ),
      ),
    labels: () => vault.labels,
    groups: () => vault.groups,
    target: { providerId: "p", model: "m", style: "compact" },
    params: {},
    roomChars: 50_000,
    web,
    maxWebSearches: 3,
  };
  return { deps, seen, jobs };
}

const opts = (patch: Partial<DreamRunOptions> = {}): DreamRunOptions => ({
  scope: { kind: "all" },
  allowAdditions: false,
  useWeb: false,
  ...patch,
});
const signal = (): AbortSignal => new AbortController().signal;

describe("prepareDream", () => {
  it("never puts a trashed or excluded note into a request", async () => {
    const { deps } = setup(() => ({ text: NONE }));
    const plan = await prepareDream(deps, opts());
    expect(plan.requests.length).toBeGreaterThan(0);
    for (const r of plan.requests)
      for (const n of r.notes) expect([N(8), N(10)]).not.toContain(n.id);
  });

  it("limits the scope to a group", async () => {
    const { deps } = setup(() => ({ text: NONE }));
    const plan = await prepareDream(deps, opts({ scope: { kind: "group", group: "kitchen" } }));
    for (const r of plan.requests) for (const n of r.notes) expect(n.group).toBe("kitchen");
  });

  it("offers additions and the web only when the run asked for them", async () => {
    const { deps } = setup(() => ({ text: NONE }), "native");
    const off = await prepareDream(deps, opts());
    expect(off.requests.every((r) => !r.allowAdditions && !r.web)).toBe(true);
    const on = await prepareDream(deps, opts({ allowAdditions: true, useWeb: true }));
    expect(on.requests.every((r) => r.allowAdditions && r.web)).toBe(true);
  });
});

describe("prompt language", () => {
  it("tells the model which language the why line is written in", async () => {
    const { deps, seen } = setup(() => ({ text: NONE }));
    const plan = await prepareDream({ ...deps, language: "Korean" }, opts());
    await executeDream({ ...deps, language: "Korean" }, plan, signal());
    expect(seen.requests.length).toBeGreaterThan(0);
    expect(seen.requests.every((r) => (r.system ?? "").includes("Korean"))).toBe(true);
  });
});

describe("executeDream", () => {
  it("keeps verified proposals, saves them, and writes nothing to a note", async () => {
    const { deps, seen } = setup((_r, kind) => ({ text: kind === "duplicate" ? MERGE : NONE }));
    const plan = await prepareDream(deps, opts());
    const out = await executeDream(deps, plan, signal());
    expect(out.error).toBeNull();
    expect(seen.requests.length).toBe(plan.requests.length);
    expect(out.kept.map((r) => r.proposal.change.action)).toEqual(["merge"]);
    expect(out.report.kept).toBe(1);
    expect((await deps.store.list()).length).toBe(1);
    expect(await deps.store.lastRun()).not.toBeNull();
  });

  it("caps the cards and drops what cannot be checked", async () => {
    const { deps } = setup(() => ({
      text: JSON.stringify({
        action: "label",
        note: N(5),
        label: "todo",
        evidence: [{ note: N(5), quote: "invented words that are not there" }],
        why: "x",
      }),
    }));
    const plan = await prepareDream(deps, opts());
    const out = await executeDream(deps, plan, signal());
    expect(out.kept).toEqual([]);
    expect(
      out.report.dropped["quote-not-found"] ?? out.report.dropped["unknown-note"],
    ).toBeGreaterThan(0);
  });

  it("respects maxProposals", async () => {
    const { deps } = setup((_r, kind) => ({ text: kind === "duplicate" ? MERGE : NONE }), null, {
      enabled: true,
      exclude: vault.exclude,
      maxProposals: 1,
    });
    const plan = await prepareDream(deps, opts());
    const out = await executeDream(deps, plan, signal());
    expect(out.kept.length).toBeLessThanOrEqual(1);
  });

  it("drops an addition when the checkbox is off, keeps a web-cited one when on", async () => {
    const web = {
      sources: [
        {
          url: "https://example.org/sourdough",
          title: "Sourdough",
          snippet: "A starter kept in the fridge needs feeding only once a week.",
          via: "native" as const,
          cited: true,
        },
      ],
      queries: ["q"],
      errors: [],
    };
    const run = async (o: DreamRunOptions) => {
      const { deps, seen } = setup(
        (_r, kind) => ({ text: kind === "related" ? ADD_WEB : NONE, web }),
        "native",
      );
      const plan = await prepareDream(deps, o);
      const out = await executeDream(deps, plan, signal());
      return { out, seen };
    };
    const off = await run(opts());
    expect(off.out.kept).toEqual([]);
    expect(off.out.report.dropped["additions-off"]).toBeGreaterThan(0);
    expect(off.seen.requests.every((r) => r.webSearch === undefined)).toBe(true);
    const on = await run(opts({ allowAdditions: true, useWeb: true }));
    expect(on.out.kept.some((r) => r.proposal.addition)).toBe(true);
    expect(on.seen.requests.every((r) => r.webSearch?.maxUses === 3)).toBe(true);
  });

  it("stops with a message on a provider error and keeps nothing half-saved", async () => {
    const { deps } = setup(() => ({ text: NONE }));
    const plan = await prepareDream(deps, opts());
    const failing = createJobStore({
      available: () => true,
      runner: () => Promise.reject(new AiError("network", "offline")),
    });
    const out = await executeDream({ ...deps, jobs: failing }, plan, signal());
    expect(out.error).not.toBeNull();
    expect(out.kept).toEqual([]);
  });
});

// ---- accept / undo over an in-memory notes store ----

function notesStore(): {
  deps: DreamAcceptDeps;
  texts: Map<string, string>;
  trashed: Set<string>;
  revs: Map<string, string>;
} {
  const texts = new Map(vault.notes.map((n) => [n.id, n.body] as const));
  const trashed = new Set<string>();
  const revs = new Map<string, string>();
  const saved = new Map<string, string>();
  let counter = 0;
  const rev = new Map<string, string>(vault.notes.map((n) => [n.id, "r0"]));
  const get = (id: string): DreamStoredNote | null => {
    const body = texts.get(id);
    const n = vault.notes.find((x) => x.id === id);
    if (body === undefined || !n) return null;
    return {
      note: { id, title: n.title, group: n.group, body },
      text: body,
      rev: rev.get(id)!,
      trashed: trashed.has(id),
    };
  };
  const deps: DreamAcceptDeps = {
    flush: () => Promise.resolve(),
    read: (id) => Promise.resolve(get(id)),
    saveRevision: (id) => {
      const rid = `rev${++counter}`;
      saved.set(rid, texts.get(id)!);
      return Promise.resolve(rid);
    },
    write: (id, text, expected) => {
      if (rev.get(id) !== expected) return Promise.reject(new Error("conflict"));
      texts.set(id, text);
      const next = `r${++counter}`;
      rev.set(id, next);
      return Promise.resolve(next);
    },
    trash: (id) => {
      trashed.add(id);
      return Promise.resolve();
    },
    untrash: (id) => {
      trashed.delete(id);
      return Promise.resolve();
    },
    move: () => Promise.resolve(),
    restoreRevision: (id, rid, expected) => {
      if (rev.get(id) !== expected) return Promise.reject(new Error("conflict"));
      texts.set(id, saved.get(rid)!);
      rev.set(id, `r${++counter}`);
      return Promise.resolve();
    },
    stamp: (t) => t,
    now: () => 1,
  };
  return { deps, texts, trashed, revs };
}

async function mergeRecord() {
  const { deps } = setup((_r, kind) => ({ text: kind === "duplicate" ? MERGE : NONE }));
  const plan = await prepareDream(deps, opts());
  const out = await executeDream(deps, plan, signal());
  return out.kept[0]!;
}

describe("accept and undo", () => {
  it("merge: adds the missing lines, moves the other note to the trash, and undo puts both back", async () => {
    const rec = await mergeRecord();
    const s = notesStore();
    const before = s.texts.get(N(1))!;
    const res = await acceptDream(rec, s.deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(s.texts.get(N(1))).toContain("- [ ] Spare socks");
    expect(s.trashed.has(N(2))).toBe(true);
    expect(s.texts.has(N(2))).toBe(true); // trashed, never deleted
    const undone = await undoDream(res.record, s.deps);
    expect(undone.result).toBe("ok");
    expect(s.texts.get(N(1))).toBe(before);
    expect(s.trashed.has(N(2))).toBe(false);
  });

  it("refuses a stale proposal and changes nothing", async () => {
    const rec = await mergeRecord();
    const s = notesStore();
    s.texts.set(N(1), `${s.texts.get(N(1))!}Edited later.\n`);
    expect(textHash(s.texts.get(N(1))!)).not.toBe(rec.proposal.bases[N(1)]);
    const res = await acceptDream(rec, s.deps);
    expect(res).toEqual({ ok: false, reason: "stale" });
    expect(s.trashed.size).toBe(0);
  });

  it("refuses as gone when a note became read-only or a code note, and changes nothing", async () => {
    const rec = await mergeRecord();
    for (const id of [N(1), N(2)]) {
      const s = notesStore();
      const before = s.texts.get(N(1));
      const read = s.deps.read.bind(s.deps);
      s.deps.read = async (x) => {
        const n = await read(x);
        return n && x === id ? { ...n, note: { ...n.note, locked: true } } : n;
      };
      expect(await acceptDream(rec, s.deps)).toEqual({ ok: false, reason: "gone" });
      expect(s.texts.get(N(1))).toBe(before);
      expect(s.trashed.size).toBe(0);
    }
  });

  it("refuses undo once the note changed since the accept", async () => {
    const rec = await mergeRecord();
    const s = notesStore();
    const res = await acceptDream(rec, s.deps);
    if (!res.ok) throw new Error("accept failed");
    await s.deps.write(N(1), `${s.texts.get(N(1))!}more\n`, (await s.deps.read(N(1)))!.rev);
    const undone = await undoDream(res.record, s.deps);
    expect(undone.result).toBe("changed");
    expect(s.texts.get(N(1))).toContain("more");
  });
});
