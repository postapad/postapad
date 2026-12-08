import { describe, expect, it } from "vitest";
import { StorageError, createNoteText, type Ulid } from "@postapad/core";
import {
  filterChecks,
  groupLabels,
  planSetLabelResolved,
  planToggleCheck,
  scanNote,
  type ScannedNote,
} from "../src/views/aggregate";
import { writeBack } from "../src/views/writeback";
import { normalizeLabels, normalizeSettings, DEFAULT_LABELS } from "@postapad/core";

const ID = "01J00000000000000000000001";
const note = (body: string): string =>
  createNoteText({
    id: ID as Ulid,
    created: "2026-01-01T00:00:00Z",
    updated: "2026-01-01T00:00:00Z",
  }) + body;
const names = ["중요", "긴급"];
const scanned = (id: string, title: string, text: string): ScannedNote => ({
  id,
  title,
  untitled: false,
  scan: scanNote(id, text, names),
});

describe("scanNote", () => {
  const text = note(
    "# T\r\n- [ ] 보고서 [중요]\r\n- [x] done ~~[긴급]~~\r\n[중요] 메모\r\n```\n[중요]\n```\n",
  );
  it("finds labels with line and snippet, resolved state, ignoring code", () => {
    const { labels } = scanNote(ID, text, names);
    expect(labels.map((l) => [l.name, l.resolved, l.index])).toEqual([
      ["중요", false, 0],
      ["긴급", true, 1],
      ["중요", false, 2],
    ]);
    expect(labels[0]!.snippet).toBe("- [ ] 보고서 [중요]");
    expect(labels[2]!.line).toBe(3);
  });
  it("finds checkboxes with same-line labels", () => {
    const { checks } = scanNote(ID, text, names);
    expect(checks.map((c) => [c.checked, c.text, c.labels])).toEqual([
      [false, "보고서 [중요]", ["중요"]],
      [true, "done ~~[긴급]~~", ["긴급"]],
    ]);
  });
});

describe("grouping and filtering", () => {
  const a = scanned("A", "A", note("- [ ] one [중요]\n[긴급]\n"));
  const b = scanned("B", "B", note("- [x] two [중요]\n~~[중요]~~\n"));
  it("groups per defined label with open and resolved", () => {
    const g = groupLabels([a, b], [...names, "없음"]);
    expect(g.map((x) => [x.name, x.open.length, x.resolved.length])).toEqual([
      ["중요", 2, 1],
      ["긴급", 1, 0],
      ["없음", 0, 0],
    ]);
  });
  it("filters checkboxes by note and label", () => {
    expect(filterChecks([a, b], { noteId: null, label: null })).toMatchObject({
      open: [{ note: { id: "A" } }],
      done: [{ note: { id: "B" } }],
    });
    expect(filterChecks([a, b], { noteId: "B", label: null }).open).toHaveLength(0);
    expect(filterChecks([a, b], { noteId: null, label: "긴급" }).done).toHaveLength(0);
    expect(filterChecks([a, b], { noteId: null, label: "중요" }).open).toHaveLength(1);
  });
});

describe("write-back plans", () => {
  const text = note("﻿".slice(0, 0) + "a\r\n- [ ] 일 [중요]\r\n- [ ] 이\r\n");
  it("toggles exactly one byte", () => {
    const hit = scanNote(ID, text, names).checks[1]!;
    const next = planToggleCheck(text, hit)!;
    expect(next.length).toBe(text.length);
    expect(next.replace("- [x] 이", "- [ ] 이")).toBe(text);
  });
  it("is stale when the target moved", () => {
    const hit = scanNote(ID, text, names).checks[1]!;
    expect(planToggleCheck(text.replace("이", "삼"), hit)).toBeNull();
  });
  it("resolves and unresolves a label, byte-exact otherwise", () => {
    const hit = scanNote(ID, text, names).labels[0]!;
    const res = planSetLabelResolved(text, names, hit, true)!;
    expect(res).toBe(text.replace("[중요]", "~~[중요]~~"));
    const hit2 = scanNote(ID, res, names).labels[0]!;
    expect(planSetLabelResolved(res, names, hit2, false)).toBe(text);
  });
});

describe("resolve stamps in the views", () => {
  const at = "2026-12-05T14:02:11+09:00";
  const text = note(
    "- [x] new ✅ 2026-12-04T10:00:00+09:00\n- [x] old ✅ 2026-12-01\n- [x] none\n- [x] newest ✅ 2026-12-05T08:00:00Z\n- [ ] open\n",
  );
  it("shows the time but not the stamp text, and sorts done newest first, unknown last", () => {
    const n = scanned("a", "A", text);
    expect(n.scan.checks[0]).toMatchObject({
      text: "new",
      resolvedAt: "2026-12-04T10:00:00+09:00",
    });
    const { done } = filterChecks([n], { noteId: null, label: null });
    expect(done.map((r) => r.hit.text)).toEqual(["newest", "new", "old", "none"]);
  });
  it("writes and removes the stamp on a toggle", () => {
    const n = scanned("a", "A", text);
    const open = n.scan.checks[4]!;
    const checked = planToggleCheck(text, open, at, names)!;
    expect(checked).toContain(`- [x] open ✅ ${at}`);
    const hit = scanNote("a", checked, names).checks[4]!;
    expect(planToggleCheck(checked, hit, at, names)).toBe(text);
  });
  it("counts a `when done` repeat from the done time when stamps are off", () => {
    const body = note("- [ ] 물주기 🔁 every week when done 📅 2026-11-01\n");
    const hit = scanNote("a", body, names).checks[0]!;
    expect(planToggleCheck(body, hit, null, names, "2026-12-08T10:00:00+09:00")).toBe(
      note(
        "- [ ] 물주기 🔁 every week when done 📅 2026-12-15\n- [x] 물주기 🔁 every week when done 📅 2026-11-01\n",
      ),
    );
  });
  it("stamps a resolved label and shows its time", () => {
    const body = note("[중요] 메모\n");
    const hit = scanNote("a", body, names).labels[0]!;
    const next = planSetLabelResolved(body, names, hit, true, at)!;
    expect(next).toContain(`~~[중요]~~ ✅ ${at} 메모`);
    const now = scanNote("a", next, names).labels[0]!;
    expect(now).toMatchObject({ resolved: true, resolvedAt: at, snippet: "~~[중요]~~ 메모" });
    expect(planSetLabelResolved(next, names, now, false)).toBe(body);
  });
});

describe("writeBack", () => {
  const mk = (conflicts: number) => {
    let stored = "v1";
    let rev = 1;
    let left = conflicts;
    const saved: string[] = [];
    return {
      saved,
      deps: {
        getText: async () => ({ text: stored, rev: String(rev) }),
        saveText: async (_id: string, text: string, expected: string) => {
          if (left > 0) {
            left--;
            stored = stored + "!";
            rev++;
            throw new StorageError("conflict", "conflict");
          }
          if (expected !== String(rev)) throw new StorageError("conflict", "conflict");
          saved.push(text);
          return "x";
        },
      },
    };
  };
  it("retries once after a conflict", async () => {
    const m = mk(1);
    expect(await writeBack(m.deps, "A", (t) => t + "+")).toBe("ok");
    expect(m.saved).toEqual(["v1!+"]);
  });
  it("gives up after a second conflict without writing", async () => {
    const m = mk(2);
    expect(await writeBack(m.deps, "A", (t) => t + "+")).toBe("conflict");
    expect(m.saved).toEqual([]);
  });
  it("reports stale when the plan declines", async () => {
    expect(await writeBack(mk(0).deps, "A", () => null)).toBe("stale");
  });
});

describe("label settings", () => {
  it("defaults, validation and dedupe", () => {
    expect(normalizeSettings({}).labels).toEqual([...DEFAULT_LABELS]);
    expect(
      normalizeLabels([
        { name: " 중요 ", color: "red" },
        { name: "중요" },
        { name: "a]b" },
        3,
        { name: "x", color: "pink" },
      ]),
    ).toEqual([
      { name: "중요", color: "red" },
      { name: "x", color: "gray" },
    ]);
    expect(normalizeLabels([])).toEqual([]);
  });
});
