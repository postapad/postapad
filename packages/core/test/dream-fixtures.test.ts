// Dreaming verification against the made-up vault in fixtures/ai/dream/ (answers.json: one model answer per case,
// expected verdict written by hand). Also checks the shape of vault.json and candidates.json, which the candidate
// finder's tests use.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isUlid,
  planDreamAccept,
  verifyDreamAnswer,
  type DreamCandidate,
  type DreamNote,
  type DreamRequest,
} from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/ai/dream/", import.meta.url));
const load = (rel: string): unknown => JSON.parse(readFileSync(join(base, rel), "utf8"));

interface VaultNote extends DreamNote {
  updated: string;
  due: string | null;
  trashed: boolean;
}
interface Vault {
  now: string;
  labels: string[];
  groups: string[];
  exclude: string[];
  notes: VaultNote[];
  web: { url: string; title: string; text: string }[];
}
interface AnswerCase {
  id: string;
  candidate: DreamCandidate;
  answer: unknown;
  expect: string;
  allowAdditions?: boolean;
  web?: boolean;
  gone?: string[];
  suppressed?: string[];
  cut?: Record<string, number>;
  change?: Record<string, unknown>;
  insertContains?: string[];
}

const vault = load("vault.json") as Vault;
const cases = (load("answers.json") as { cases: AnswerCase[] }).cases;
const byId = new Map(vault.notes.map((n) => [n.id, n]));

function request(c: AnswerCase): DreamRequest {
  return {
    candidate: c.candidate,
    notes: c.candidate.notes.map((id) => {
      const n = byId.get(id)!;
      const len = c.cut?.[id];
      return {
        id,
        title: n.title,
        group: n.group,
        text: len === undefined ? n.body : n.body.slice(0, len),
        cut: len !== undefined,
      };
    }),
    labels: vault.labels,
    groups: vault.groups,
    allowAdditions: c.allowAdditions === true,
    web: c.web === true,
  };
}

function current(c: AnswerCase) {
  return (id: string): DreamNote | null => {
    const n = byId.get(id);
    if (n === undefined || n.trashed || (c.gone ?? []).includes(id)) return null;
    return { id: n.id, title: n.title, group: n.group, body: n.body };
  };
}

describe("fixtures/ai/dream shape", () => {
  it("vault notes have unique ULIDs and known groups", () => {
    const ids = vault.notes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of vault.notes) {
      expect(isUlid(n.id), n.id).toBe(true);
      expect(vault.groups).toContain(n.group);
    }
  });

  it("candidates.json names only vault notes", () => {
    const text = JSON.stringify(load("candidates.json"));
    for (const id of text.match(/01JDREAM[0-9A-Z]{18}/g) ?? []) expect(byId.has(id), id).toBe(true);
  });

  it("answer cases name only candidates over live vault notes", () => {
    const seen = new Set<string>();
    for (const c of cases) {
      expect(seen.has(c.id), c.id).toBe(false);
      seen.add(c.id);
      for (const id of c.candidate.notes)
        expect(byId.get(id)?.trashed, `${c.id} ${id}`).toBe(false);
    }
  });
});

describe("fixtures/ai/dream answers", () => {
  for (const c of cases) {
    it(`answers/${c.id}`, () => {
      const answer = typeof c.answer === "string" ? c.answer : JSON.stringify(c.answer);
      const web =
        c.web === true ? (url: string) => vault.web.find((w) => w.url === url) : undefined;
      const cur = current(c);
      const v = verifyDreamAnswer(request(c), answer, {
        current: cur,
        web,
        suppressed: new Set(c.suppressed ?? []),
      });
      if (c.expect === "ok") {
        expect(v.ok ? "ok" : v.none ? "none" : `${v.reason}: ${v.detail}`).toBe("ok");
        if (!v.ok) return;
        if (c.change) expect(v.proposal.change).toMatchObject(c.change);
        const sources = v.proposal.change.action === "add" ? v.proposal.change.sources.length : 0;
        expect(v.proposal.evidence.length + sources).toBeGreaterThan(0);
        for (const e of v.proposal.evidence)
          expect(cur(e.noteId)!.body.slice(e.from, e.to)).toBe(e.quote);
        if (v.proposal.change.action === "add") {
          expect(v.proposal.addition).toBe(true);
          for (const s of c.insertContains ?? []) expect(v.proposal.change.insert).toContain(s);
        }
        // Accept right away plans edits that apply cleanly to the current bodies.
        const plan = planDreamAccept(v.proposal, cur);
        expect(plan.ok).toBe(true);
        if (!plan.ok) return;
        for (const e of plan.edits)
          for (const t of e.edits) expect(cur(e.noteId)!.body.slice(t.from, t.to)).toBe(t.expected);
      } else if (c.expect === "none") {
        expect(v).toEqual({ ok: false, none: true });
      } else {
        expect(v.ok || v.none ? "accepted" : v.reason).toBe(c.expect);
      }
    });
  }
});
