import { describe, expect, it } from "vitest";
import { formatSnippet, snippetPlainText } from "./snippet";

describe("formatSnippet", () => {
  it("shows the title of a note link", () => {
    expect(snippetPlainText("see [[01ABC|Project plan]] now")).toBe("see Project plan now");
    expect(snippetPlainText("see [[Plain title]]")).toBe("see Plain title");
  });

  it("drops emphasis markers and keeps the kind", () => {
    expect(formatSnippet("a **b** *c* ~~d~~ `e`")).toEqual([
      { kind: "text", text: "a " },
      { kind: "strong", text: "b" },
      { kind: "text", text: " " },
      { kind: "em", text: "c" },
      { kind: "text", text: " " },
      { kind: "del", text: "d" },
      { kind: "text", text: " " },
      { kind: "code", text: "e" },
    ]);
  });

  it("turns defined labels into label parts and leaves other brackets alone", () => {
    const parts = formatSnippet("[Todo] fix [draft] now", ["todo"]);
    expect(parts[0]).toEqual({ kind: "label", text: "Todo" });
    expect(snippetPlainText("[Todo] fix [draft] now", ["todo"])).toBe("[Todo] fix [draft] now");
  });

  it("keeps ISO dates as one part", () => {
    const parts = formatSnippet("due 2026-12-07 or 2026-12-08T09:30 ok");
    expect(parts.filter((p) => p.kind === "date").map((p) => p.text)).toEqual([
      "2026-12-07",
      "2026-12-08T09:30",
    ]);
  });

  it("shows link text only", () => {
    expect(snippetPlainText("a [site](https://x.test) and ![img](a.png)")).toBe("a site and img");
  });

  it("keeps the due sign with its date as one part", () => {
    expect(formatSnippet("Pay rent 📅 2026-12-21")).toEqual([
      { kind: "text", text: "Pay rent " },
      { kind: "date", text: "2026-12-21", sign: "due" },
    ]);
    expect(snippetPlainText("Pay rent 📅 2026-12-21")).toBe("Pay rent 📅 2026-12-21");
  });

  it("shows a struck-through label as a muted label part", () => {
    expect(formatSnippet("~~[idea] ship it~~", ["idea"])).toEqual([
      { kind: "label", text: "idea", muted: true },
      { kind: "del", text: " ship it" },
    ]);
  });
});
