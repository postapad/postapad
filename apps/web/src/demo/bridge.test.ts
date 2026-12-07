import { describe, expect, it } from "vitest";
import { isTrustedMessage, themeFromMessage } from "./bridge";

describe("demo bridge messages", () => {
  const parent = {};
  it("hears only the framing page of the same origin", () => {
    expect(
      isTrustedMessage({ origin: "https://a.test", source: parent }, "https://a.test", parent),
    ).toBe(true);
    // Another origin, even from the right window.
    expect(
      isTrustedMessage({ origin: "https://b.test", source: parent }, "https://a.test", parent),
    ).toBe(false);
    // The right origin, but not the framing window.
    expect(
      isTrustedMessage({ origin: "https://a.test", source: {} }, "https://a.test", parent),
    ).toBe(false);
    // An opaque origin (a frame without a same-origin right) is never trusted.
    expect(isTrustedMessage({ origin: "null", source: parent }, "null", parent)).toBe(false);
  });

  it("accepts a theme message only in exactly the agreed shape", () => {
    const ok = { type: "postapad-demo", event: "theme" };
    expect(themeFromMessage({ ...ok, theme: "dark" })).toBe("dark");
    expect(themeFromMessage({ ...ok, theme: "light" })).toBe("light");
    expect(themeFromMessage({ ...ok, theme: "system" })).toBeNull();
    expect(themeFromMessage({ ...ok, theme: "<b>x</b>" })).toBeNull();
    expect(themeFromMessage({ type: "other", event: "theme", theme: "dark" })).toBeNull();
    expect(themeFromMessage({ type: "postapad-demo", event: "ready", theme: "dark" })).toBeNull();
    expect(themeFromMessage("theme")).toBeNull();
    expect(themeFromMessage(null)).toBeNull();
  });
});
