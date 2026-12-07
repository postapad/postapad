import { describe, expect, it } from "vitest";
import { redactRecord, redactString } from "./log";

const ctx = { home: "C:\\Users\\alice", vault: "C:\\Users\\alice\\Documents\\Postapad" };

describe("log redaction", () => {
  it("replaces vault and home paths in both slash styles", () => {
    expect(redactString("open C:\\Users\\alice\\Documents\\Postapad\\a.md", ctx)).toBe(
      "open <vault>\\a.md",
    );
    expect(redactString("c:/users/alice/Documents/Postapad/x", ctx)).toBe("<vault>/x");
    expect(redactString("cache at C:\\Users\\alice\\AppData", ctx)).toBe("cache at ~\\AppData");
  });
  it("reduces URLs to their scheme", () => {
    expect(redactString("failed https://example.com/secret?token=1 now", ctx)).toBe(
      "failed https: now",
    );
  });
  it("drops key-shaped strings", () => {
    const rec = redactRecord(
      {
        a: "sk-ant-abcdefghijklmnopqrstuvwx",
        b: "A".repeat(48),
        c: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        n: 3,
        ok: true,
      },
      ctx,
    );
    expect(rec.a).toBe("<secret>");
    expect(rec.b).toBe("<secret>");
    expect(rec.c).toBe("01ARZ3NDEKTSV4RRFFQ69G5FAV"); // note ids are allowed
    expect(rec.n).toBe(3);
    expect(rec.ok).toBe(true);
  });
  it("masks bearer tokens and x-api-key values", () => {
    expect(redactString("auth Bearer abcdefgh12345 sent", ctx)).toBe("auth Bearer <secret> sent");
    expect(redactString("x-api-key: AbCdEfGh12345678", ctx)).toBe("x-api-key: <secret>");
    expect(redactString('{"x-api-key":"AbCdEfGh12345678"}', ctx)).toBe('{"x-api-key":"<secret>"}');
  });
});
