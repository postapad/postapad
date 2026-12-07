import { describe, expect, it } from "vitest";
import {
  clampMaxProposals,
  countDreamVerdict,
  dreamAdditionSupported,
  dreamAllowedActions,
  dreamCandidateId,
  dreamFingerprint,
  dreamMergeLines,
  dreamPrompt,
  dreamScore,
  emptyDreamReport,
  findDreamQuote,
  isDreamExcluded,
  isDreamLocked,
  normalizeDreamSettings,
  planDreamAccept,
  rankDreamProposals,
  verifyDreamAnswer,
  type DreamCandidate,
  type DreamNote,
  type DreamProposal,
  type DreamRequest,
} from "./index";
import { parseNote } from "../../format/parse";

const A = "01JDREAMTEST0000000000000A";
const B = "01JDREAMTEST0000000000000B";

function setup(
  bodies: Record<string, string>,
  candidate: Partial<DreamCandidate> = {},
  extra: Partial<DreamRequest> = {},
) {
  const notes: Record<string, DreamNote> = {};
  for (const [id, body] of Object.entries(bodies))
    notes[id] = { id, title: `T${id.slice(-1)}`, group: "g", body };
  const cand: DreamCandidate = {
    id: "c",
    kind: "related",
    notes: Object.keys(bodies),
    strength: 0.5,
    ...candidate,
  };
  const req: DreamRequest = {
    candidate: cand,
    notes: Object.values(notes).map((n) => ({
      id: n.id,
      title: n.title,
      group: n.group,
      text: n.body,
      cut: false,
    })),
    labels: ["todo"],
    groups: ["g", "h"],
    allowAdditions: false,
    web: false,
    ...extra,
  };
  const current = (id: string): DreamNote | null => notes[id] ?? null;
  return { req, notes, current };
}

describe("findDreamQuote", () => {
  it("maps a normalized match back to exact body offsets", () => {
    const body = "Intro\r\nShe said “hello   there” — twice.";
    const m = findDreamQuote(body, 'said "hello there" - twice');
    expect(m).not.toBeNull();
    expect(body.slice(m!.from, m!.to)).toBe("said “hello   there” — twice");
    expect(m!.count).toBe(1);
  });

  it("matches decomposed Korean (NFD) against a composed quote", () => {
    const body = "메모: " + "회의 일정".normalize("NFD") + " 확인";
    const m = findDreamQuote(body, "회의 일정");
    expect(m).not.toBeNull();
    expect(body.slice(m!.from, m!.to).normalize("NFC")).toBe("회의 일정");
  });

  it("rejects too-short quotes and counts repeats", () => {
    expect(findDreamQuote("ab ab ab", "ab")).toBeNull();
    expect(findDreamQuote("the cat; the cat", "the cat")!.count).toBe(2);
  });

  it("drops an ellipsis at the end of a quote", () => {
    expect(findDreamQuote("one two three four", "two three…")).not.toBeNull();
  });
});

describe("dreamMergeLines", () => {
  it("moves the lines the kept note lacks, in order, without blank lines", () => {
    expect(dreamMergeLines("a\nb\n", "a\n\nc\nb\nd\n")).toEqual(["c", "d"]);
  });

  it("moves a fenced code block whole when it differs", () => {
    const into = "x\n```\nsame\n```\n";
    const from = "x\n```\nsame\nmore\n```\n";
    expect(dreamMergeLines(into, from)).toEqual(["```", "same", "more", "```"]);
  });

  it("ignores trailing spaces and CRLF", () => {
    expect(dreamMergeLines("a  \r\nb\r\n", "a\nb   \n")).toEqual([]);
  });
});

describe("dreamAdditionSupported", () => {
  const q = ["The museum opens at 9:30 and closes at 18:00 on weekdays."];
  it("accepts a restatement of the quote", () => {
    expect(dreamAdditionSupported("The museum opens at 9:30 on weekdays.", q)).toBe(true);
  });
  it("refuses a number the quote does not have", () => {
    expect(dreamAdditionSupported("The museum opens at 9:00 on weekdays.", q)).toBe(false);
  });
  it("refuses unrelated text and text much longer than the sources", () => {
    expect(dreamAdditionSupported("Tickets are free for everyone today.", q)).toBe(false);
    expect(dreamAdditionSupported("museum ".repeat(40), ["museum"])).toBe(false);
  });
});

describe("verifyDreamAnswer (rules not covered by fixtures)", () => {
  it("refuses an anchor inside an existing link or code", () => {
    const { req, current } = setup({
      [A]: "see `budget plan` here\n",
      [B]: "budget plan for March\n",
    });
    const v = verifyDreamAnswer(
      req,
      JSON.stringify({
        action: "link",
        from: A,
        to: B,
        anchor: "budget plan",
        evidence: [{ note: B, quote: "budget plan for March" }],
        why: "x",
      }),
      { current },
    );
    expect(v.ok || v.none ? "kept" : v.reason).toBe("anchor-not-found");
  });

  it("refuses a link where one already exists", () => {
    const { req, current } = setup({
      [A]: `budget plan [[${B}]]\n`,
      [B]: "budget plan for March\n",
    });
    const v = verifyDreamAnswer(
      req,
      JSON.stringify({
        action: "link",
        from: A,
        to: B,
        anchor: "budget plan",
        evidence: [{ note: B, quote: "budget plan for March" }],
      }),
      { current },
    );
    expect(v.ok || v.none ? "kept" : v.reason).toBe("already-linked");
  });

  it("tidies CRLF notes with an LF answer and keeps the note's line breaks", () => {
    const { req, current } = setup(
      { [A]: "*  one\r\n*  two\r\n" },
      { kind: "orphan", strength: 1 },
    );
    const v = verifyDreamAnswer(
      req,
      JSON.stringify({
        action: "tidy",
        note: A,
        old: "*  one\n*  two",
        new: "- one\n- two",
        evidence: [{ note: A, quote: "*  one" }],
      }),
      { current },
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.proposal.change).toMatchObject({
      action: "tidy",
      old: "*  one\r\n*  two",
      new: "- one\r\n- two",
      at: 0,
    });
  });

  it("refuses a tidy that turns a label into a link or checks a box", () => {
    const { req, current } = setup(
      { [A]: "[todo] call\n- [ ] pay\n" },
      { kind: "orphan", strength: 1 },
    );
    const run = (old: string, neu: string) => {
      const v = verifyDreamAnswer(
        req,
        JSON.stringify({
          action: "tidy",
          note: A,
          old,
          new: neu,
          evidence: [{ note: A, quote: "call" }],
        }),
        { current },
      );
      return v.ok || v.none ? "kept" : v.reason;
    };
    expect(run("[todo] call", "[todo](call)")).toBe("tidy-changes-marks");
    expect(run("- [ ] pay", "- [x] pay")).toBe("tidy-changes-words");
  });

  it("ignores ids that are in the request but not in the candidate", () => {
    const { req, current } = setup(
      { [A]: "alpha beta gamma\n", [B]: "alpha beta delta\n" },
      { notes: [A] },
    );
    const v = verifyDreamAnswer(
      req,
      JSON.stringify({
        action: "link",
        from: A,
        to: B,
        anchor: "alpha",
        evidence: [{ note: B, quote: "alpha beta delta" }],
      }),
      { current },
    );
    expect(v.ok || v.none ? "kept" : v.reason).toBe("unknown-note");
  });

  it("accepts ids in any case and reports canonical ids", () => {
    const { req, current } = setup({ [A]: "alpha beta gamma\n", [B]: "delta epsilon\n" });
    const v = verifyDreamAnswer(
      req,
      JSON.stringify({
        action: "link",
        from: A.toLowerCase(),
        to: B.toLowerCase(),
        anchor: "alpha",
        evidence: [{ note: B.toLowerCase(), quote: "delta epsilon" }],
      }),
      { current },
    );
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.proposal.change).toMatchObject({ from: A, to: B });
  });
});

function proposal(): {
  p: DreamProposal;
  notes: Record<string, DreamNote>;
  current: (id: string) => DreamNote | null;
} {
  const { req, notes, current } = setup(
    { [A]: "one\ntwo\n", [B]: "one\nthree\n" },
    { kind: "duplicate", strength: 0.9 },
  );
  const v = verifyDreamAnswer(
    req,
    JSON.stringify({ action: "merge", into: A, from: B, evidence: [{ note: B, quote: "three" }] }),
    { current },
  );
  if (!v.ok) throw new Error("expected a proposal");
  return { p: v.proposal, notes, current };
}

describe("planDreamAccept", () => {
  it("merges: appends the missing lines and trashes the other note", () => {
    const { p, current } = proposal();
    const plan = planDreamAccept(p, current);
    expect(plan).toEqual({
      ok: true,
      edits: [
        {
          noteId: A,
          base: p.bases[A],
          edits: [{ from: 8, to: 8, expected: "", insert: "\nthree\n" }],
        },
      ],
      trash: [B],
      move: null,
    });
  });

  it("refuses when a touched note changed or is gone", () => {
    const { p, notes, current } = proposal();
    notes[B] = { ...notes[B]!, body: "one\nthree\nfour\n" };
    expect(planDreamAccept(p, current)).toEqual({ ok: false, reason: "stale" });
    expect(planDreamAccept(p, (id) => (id === B ? null : current(id)))).toEqual({
      ok: false,
      reason: "gone",
    });
  });

  it("treats a note that became read-only or a code note as gone", () => {
    const { p, current } = proposal();
    for (const id of [A, B]) {
      const locked = (x: string) => {
        const n = current(x);
        return n && x === id ? { ...n, locked: true } : n;
      };
      expect(planDreamAccept(p, locked)).toEqual({ ok: false, reason: "gone" });
    }
  });

  it("adds a label as a text edit and moves a group without edits", () => {
    const { req, current } = setup({ [A]: "note text here\n" }, { kind: "orphan", strength: 1 });
    const ev = [{ note: A, quote: "note text" }];
    const label = verifyDreamAnswer(
      req,
      JSON.stringify({ action: "label", note: A, label: "todo", evidence: ev }),
      { current },
    );
    const group = verifyDreamAnswer(
      req,
      JSON.stringify({ action: "group", note: A, group: "h", evidence: ev }),
      { current },
    );
    if (!label.ok || !group.ok) throw new Error("expected proposals");
    const lp = planDreamAccept(label.proposal, current);
    expect(lp.ok && lp.edits[0]!.edits[0]!.insert).toBe("[todo]\n");
    expect(planDreamAccept(group.proposal, current)).toEqual({
      ok: true,
      edits: [],
      trash: [],
      move: { noteId: A, group: "h" },
    });
  });
});

describe("isDreamLocked", () => {
  it("locks read-only notes and code notes, not ordinary notes", () => {
    const fm = (line: string) => parseNote(`---\n${line}\n---\nbody\n`);
    expect(isDreamLocked(fm("postapad: 1"))).toBe(false);
    expect(isDreamLocked(parseNote("no frontmatter\n"))).toBe(false);
    expect(isDreamLocked(fm("postapad: 2"))).toBe(true);
    expect(isDreamLocked(fm("code: ts"))).toBe(true);
    expect(isDreamLocked(fm("code: true"))).toBe(true);
    expect(isDreamLocked(fm('code: ""'))).toBe(false);
  });
});

describe("ranking and report", () => {
  it("keeps the best proposals up to the cap, one per fingerprint, ties by fingerprint", () => {
    const { p } = proposal();
    const mk = (fingerprint: string, score: number): DreamProposal => ({
      ...p,
      fingerprint,
      score,
    });
    const r = rankDreamProposals(
      [mk("b", 0.5), mk("a", 0.5), mk("c", 0.9), mk("c", 0.1), mk("d", 0.2)],
      2,
    );
    expect(r.kept.map((x) => x.fingerprint)).toEqual(["c", "a"]);
    expect(r.overCap).toBe(2);
  });

  it("clamps the cap to 1..10 with default 5", () => {
    expect(clampMaxProposals(undefined)).toBe(5);
    expect(clampMaxProposals(50)).toBe(10);
    expect(clampMaxProposals(0)).toBe(1);
  });

  it("scores by strength, action and evidence", () => {
    expect(dreamScore(1, "merge", 3)).toBe(1);
    expect(dreamScore(1, "merge", 1)).toBeLessThan(dreamScore(1, "merge", 2));
    expect(dreamScore(0.5, "tidy", 3)).toBeLessThan(dreamScore(0.5, "link", 3));
    expect(dreamScore(Number.NaN, "link", 3)).toBe(0);
  });

  it("fingerprints ignore direction and id case", () => {
    const l1 = dreamFingerprint({ action: "link", from: A, to: B, anchor: "x", at: 0 });
    const l2 = dreamFingerprint({
      action: "link",
      from: B.toLowerCase(),
      to: A,
      anchor: "y",
      at: 3,
    });
    expect(l1).toBe(l2);
    expect(dreamCandidateId("duplicate", [B, A])).toBe(`duplicate:${A},${B}`);
  });

  it("counts drops and nones", () => {
    let r = emptyDreamReport();
    r = countDreamVerdict(r, { ok: false, none: true });
    r = countDreamVerdict(r, { ok: false, none: false, reason: "quote-not-found", detail: "" });
    r = countDreamVerdict(r, { ok: false, none: false, reason: "quote-not-found", detail: "" });
    expect(r.none).toBe(1);
    expect(r.dropped).toEqual({ "quote-not-found": 2 });
  });
});

describe("settings", () => {
  it("defaults to off and normalizes fields", () => {
    expect(normalizeDreamSettings(null)).toEqual({ enabled: false, exclude: [], maxProposals: 5 });
    expect(
      normalizeDreamSettings({ enabled: "yes", exclude: ["a", "a", 3, ""], maxProposals: 7.4 }),
    ).toEqual({
      enabled: false,
      exclude: ["a"],
      maxProposals: 7,
    });
  });

  it("excludes a group and its sub-groups only", () => {
    expect(isDreamExcluded("private", ["private"])).toBe(true);
    expect(isDreamExcluded("private/x", ["private"])).toBe(true);
    expect(isDreamExcluded("privateer", ["private"])).toBe(false);
  });
});

describe("prompts", () => {
  const { req } = setup(
    { [A]: "alpha\n", [B]: "beta\n" },
    { kind: "orphan", notes: [A, B], strength: 1 },
  );

  it("lists only the allowed actions; add only with the checkbox, web shape only with web", () => {
    expect(dreamAllowedActions(req)).toEqual(["link", "label", "group", "tidy"]);
    const off = dreamPrompt(req, "full").system;
    expect(off).not.toContain('"action":"add"');
    expect(off).not.toContain('"action":"merge"');
    const on = dreamPrompt({ ...req, allowAdditions: true }, "full").system;
    expect(on).toContain('"action":"add"');
    expect(on).not.toContain('"web"');
    expect(dreamPrompt({ ...req, allowAdditions: true, web: true }, "full").system).toContain(
      '"web":"URL',
    );
  });

  it("compact is shorter and has a worked example", () => {
    const full = dreamPrompt(req, "full").system;
    const compact = dreamPrompt(req, "compact").system;
    expect(compact.length).toBeLessThan(full.length);
    expect(compact).toContain("Example");
  });

  it("puts the notes, labels and groups in the user message", () => {
    const user = dreamPrompt(req, "full").user;
    expect(user).toContain(`<<<NOTE id=${A} title="TA" group="g">>>\nalpha\n\n<<<END NOTE ${A}>>>`);
    expect(user).toContain("Defined labels: todo");
    expect(user).toContain("Groups: g, h");
  });
});
