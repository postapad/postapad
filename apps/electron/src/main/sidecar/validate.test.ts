import { DEFAULT_LIMITS } from "@postapad/sidecar-client";
import { describe, expect, it } from "vitest";
import { checkRendererRequest } from "./validate";

const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const check = (method: string, params: unknown) =>
  checkRendererRequest({ id: 1, method, params }, DEFAULT_LIMITS);

describe("renderer request check", () => {
  it("accepts well-formed requests", () => {
    expect(check("read", { id: ULID }).ok).toBe(true);
    expect(check("list", {}).ok).toBe(true);
    expect(check("create", { text: "x", group: "a/b" }).ok).toBe(true);
  });
  it("rejects host and unknown methods", () => {
    for (const m of ["$hello", "$open", "$cancel", "nope", "__proto__", "constructor"]) {
      expect(check(m, {})).toMatchObject({ ok: false, code: "unknown-method" });
    }
  });
  it("rejects bad shapes and path-like strings", () => {
    expect(check("read", {})).toMatchObject({ ok: false, code: "bad-params" });
    expect(check("read", { id: ULID, extra: 1 })).toMatchObject({ ok: false });
    expect(check("read", [ULID])).toMatchObject({ ok: false });
    for (const group of ["C:\\x", "/abs", "a/../b", "a\\b", "a:b", "a\u0000b"]) {
      expect(check("create", { text: "x", group }), group).toMatchObject({ ok: false });
    }
    expect(check("readForeign", { path: "/etc/passwd" })).toMatchObject({ ok: false });
    expect(check("readForeign", { path: "C:/Windows/x" })).toMatchObject({ ok: false });
  });
  it("rejects ill-formed Unicode and oversized text", () => {
    expect(check("create", { text: "\ud800" })).toMatchObject({ ok: false });
    const big = "a".repeat(DEFAULT_LIMITS.maxNoteBytes + 1);
    expect(check("create", { text: big })).toMatchObject({ ok: false });
  });
});
