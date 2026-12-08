import { describe, expect, it } from "vitest";
import { createNoteText, type Ulid } from "@postapad/core";
import { computeLivePreview, type InlineSpec } from "../src/editor/live-preview";
import { stampChipText } from "../src/editor/stamp-chips";
import { groupLabels, scanNote, type ScannedNote } from "../src/views/aggregate";

const head = createNoteText({
  id: "01J00000000000000000000001" as Ulid,
  created: "2026-01-01T00:00:00Z",
  updated: "2026-01-01T00:00:00Z",
});
type Chip = Extract<InlineSpec, { type: "chiptext" }>;
const chips = (specs: InlineSpec[]): Chip[] =>
  specs.filter((s): s is Chip => s.type === "chiptext");
const labels = [{ name: "긴급", color: "red" }];

describe("stamp chips", () => {
  it("draws the stamp of a checked box and of a resolved label as chips, the text untouched", () => {
    const text = `${head}- [x] 우유 ✅ 2026-12-04\n앞 ~~[긴급]~~ ✅ 2026-12-05 뒤\n`;
    const got = chips(computeLivePreview(text, [], undefined, labels));
    expect(got.map((c) => c.text)).toEqual(["✓ 2026-12-04", "✓ 2026-12-05"]);
    const first = got[0]!;
    expect(text.slice(first.from, first.to)).toBe("✅ 2026-12-04");
    expect(first.title).toBe("✅ 2026-12-04");
  });
  it("shows the raw stamp while a selection touches it", () => {
    const text = `${head}- [x] 우유 ✅ 2026-12-04\n`;
    const at = text.indexOf("✅") + 3;
    const specs = computeLivePreview(text, [{ from: at, to: at }]);
    expect(chips(specs)).toHaveLength(0);
    expect(specs.some((s) => s.type === "mark" && s.cls.includes("cm-md-stamp-raw"))).toBe(true);
  });
  it("leaves a stamp that belongs to no item as text", () => {
    expect(
      chips(computeLivePreview(`${head}- [ ] 우유 ✅ 2026-12-04\n일반 ✅ 2026-12-04\n`, [])),
    ).toEqual([]);
  });
  it("formats date-times in the device zone to the minute and date-only as is", () => {
    const t = "2026-12-06T14:03:09+09:00";
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    expect(stampChipText(t)).toBe(
      `✓ ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`,
    );
    expect(stampChipText("2026-12-06")).toBe("✓ 2026-12-06");
  });
});

describe("resolved order", () => {
  const text = `${head}~~[긴급]~~ ✅ 2026-12-01\n~~[긴급]~~ ✅ 2026-12-04\n~~[긴급]~~\n`;
  const notes: ScannedNote[] = [
    { id: "a", title: "A", untitled: false, scan: scanNote("a", text, ["긴급"]) },
  ];
  const times = (order: "newest" | "oldest") =>
    groupLabels(notes, ["긴급"], order)[0]!.resolved.map((r) => r.hit.resolvedAt);
  it("sorts newest or oldest first and keeps unknown times last", () => {
    expect(times("newest")).toEqual(["2026-12-04", "2026-12-01", null]);
    expect(times("oldest")).toEqual(["2026-12-01", "2026-12-04", null]);
  });
});
