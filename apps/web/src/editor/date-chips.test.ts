import { describe, expect, it } from "vitest";
import { pushDateChips } from "./date-chips";
import type { InlineSpec } from "./live-preview";

const ctx = { now: Date.parse("2026-12-10T12:00:00Z"), zone: "UTC" };
const note = (body: string) => `---\nid: 01J00000000000000000000000\npostapad: 1\n---\n${body}`;
const run = (text: string, sels: { from: number; to: number }[] = [], labels: string[] = []) => {
  const out: InlineSpec[] = [];
  pushDateChips(out, text, sels, labels, ctx, "en");
  return out;
};

describe("date chips", () => {
  it("draws a due mark as a chip over the whole mark, leading space included", () => {
    const text = note("- [ ] send 📅 2026-12-12\n");
    const [chip] = run(text);
    expect(chip).toMatchObject({ type: "chiptext" });
    const c = chip as Extract<InlineSpec, { type: "chiptext" }>;
    expect(text.slice(c.from, c.to)).toBe(" 📅 2026-12-12");
    expect(c.text).toBe("📅 Dec 12");
    expect(c.cls).not.toContain("overdue");
  });
  it("marks an open item past due as overdue, a done or plain one not", () => {
    const open = run(note("- [ ] a 📅 2026-12-01\n"))[0] as { cls: string };
    expect(open.cls).toContain("cm-md-date-overdue");
    const done = run(note("- [x] a 📅 2026-12-01 ✅ 2026-12-01\n"))[0] as { cls: string };
    expect(done.cls).toContain("cm-md-date-done");
    const plain = run(note("dentist 📅 2026-12-01\n"))[0] as { cls: string };
    expect(plain.cls).toContain("cm-md-date-past");
    expect(plain.cls).not.toContain("overdue");
  });
  it("shows a start and a due chip, the time of day for a date-time", () => {
    const out = run(note("## Release 🛫 2026-12-11 📅 2026-12-20T17:00:00+00:00\n")) as {
      text: string;
    }[];
    expect(out.map((s) => s.text)).toEqual(["🛫 Dec 11", "📅 Dec 20 5:00 PM"]);
  });
  it("keeps the raw mark while a selection touches it", () => {
    const text = note("- [ ] a 📅 2026-12-12\n");
    const at = text.indexOf("📅");
    expect(run(text, [{ from: at, to: at }])).toHaveLength(0);
    expect(run(text, [{ from: 0, to: 1 }])).toHaveLength(1);
  });
  it("leaves invalid dates, code and table rows as text, and never reads the frontmatter", () => {
    expect(run(note("a 📅 2026-02-30\n"))).toHaveLength(0);
    expect(run(note("```\na 📅 2026-12-12\n```\n"))).toHaveLength(0);
    expect(run(note("| a 📅 2026-12-12 |\n"))).toHaveLength(0);
    expect(run(note("text 📅 2026-12-12 more\n"))).toHaveLength(0);
  });
});
