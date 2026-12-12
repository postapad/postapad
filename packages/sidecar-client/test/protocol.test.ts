import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIMITS,
  RENDERER_METHODS,
  decodeBase64,
  decodeRequestLine,
  decodeSidecarFrame,
  encodeBase64,
  encodeRequest,
  validateParams,
} from "../src/index";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";

describe("framing", () => {
  it("writes id first and ends the line with a newline", () => {
    const line = encodeRequest({ id: 17, conn: 1, method: "read", params: { id: ID } });
    expect(line).toBe(`{"id":17,"conn":1,"method":"read","params":{"id":"${ID}"}}\n`);
    expect(line.indexOf("\n")).toBe(line.length - 1);
  });

  it("escapes newlines inside text", () => {
    const line = encodeRequest({ id: 1, conn: 1, method: "create", params: { text: "a\nb\r\nc" } });
    expect(line.slice(0, -1)).not.toContain("\n");
  });

  it("round-trips base64 like Buffer", () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      const text = encodeBase64(bytes);
      expect(text).toBe(Buffer.from(bytes).toString("base64"));
      expect([...decodeBase64(text)!]).toEqual([...bytes]);
    }
    expect(decodeBase64("abc")).toBeNull();
    expect(decodeBase64("ab!d")).toBeNull();
  });
});

describe("validateParams", () => {
  const ok = (m: string, p: unknown) => validateParams(m, p, DEFAULT_LIMITS);
  it("accepts well-formed params", () => {
    expect(ok("read", { id: ID })).toBeNull();
    expect(ok("list", {})).toBeNull();
    expect(ok("writeVaultFile", { name: "labels.json", text: "{}", expectedRev: null })).toBeNull();
    expect(ok("putBlob", { noteId: ID, name: "a.png", bytes: "AAEC+vv8/Q==" })).toBeNull();
    expect(
      ok("saveRevision", { noteId: ID, retention: { keepAllDays: 1, dailyDays: 2, cap: 3 } }),
    ).toBeNull();
  });
  it("accepts a multi-megabyte attachment (one regular expression over it overflowed the stack)", () => {
    const big = new Uint8Array(6 * 1024 * 1024 + 1).map((_, i) => (i * 131 + 17) & 255);
    const text = encodeBase64(big);
    expect(ok("putBlob", { noteId: ID, name: "photo.png", bytes: text })).toBeNull();
    expect(decodeBase64(text)).toEqual(big);
    for (const bad of ["AAA", "A=AA", "AAA=A", "AA==AAAA", "AA=A", "\u00c5AAA"]) {
      expect(ok("putBlob", { noteId: ID, name: "a.png", bytes: bad })).not.toBeNull();
    }
    expect(ok("putBlob", { noteId: ID, name: "a.png", bytes: "" })).toBeNull();
  });
  it("rejects unknown fields, missing fields and wrong types", () => {
    expect(ok("read", { id: ID, extra: 1 })).not.toBeNull();
    expect(ok("read", {})).not.toBeNull();
    expect(ok("read", { id: "nope" })).not.toBeNull();
    expect(ok("createMany", { items: [{ text: 1 }] })).not.toBeNull();
    expect(ok("createMany", { items: [], chunkSize: 0 })).not.toBeNull();
    expect(ok("write", { id: ID, text: "x", expectedRev: "r".repeat(65) })).not.toBeNull();
    expect(ok("nonsense", {})).not.toBeNull();
    expect(ok("read", null)).not.toBeNull();
  });
  it("rejects path-like strings with backslash, colon or control characters, and lone surrogates", () => {
    expect(ok("createGroup", { path: "a\\b" })).not.toBeNull();
    expect(ok("createGroup", { path: "C:x" })).not.toBeNull();
    expect(ok("createGroup", { path: "a\u0000b" })).not.toBeNull();
    expect(ok("create", { text: "\ud800" })).not.toBeNull();
    expect(ok("createGroup", { path: "한글/폴더" })).toBeNull();
  });
  it("enforces limits", () => {
    const small = { ...DEFAULT_LIMITS, maxNoteBytes: 4, maxReadMany: 2 };
    expect(validateParams("create", { text: "12345" }, small)).not.toBeNull();
    expect(validateParams("create", { text: "한" }, small)).toBeNull();
    expect(validateParams("readMany", { ids: ["a", "b", "c"] }, small)).not.toBeNull();
  });
  it("lists every method for renderers", () => {
    for (const m of RENDERER_METHODS)
      expect(validateParams(m, { zzz: 1 }, DEFAULT_LIMITS)).not.toBeNull();
    expect(RENDERER_METHODS.some((m) => m.startsWith("$"))).toBe(false);
  });
});

describe("decodeRequestLine", () => {
  it("accepts valid requests and host methods only on conn 0", () => {
    expect(decodeRequestLine(`{"id":1,"conn":1,"method":"list","params":{}}`).ok).toBe(true);
    expect(decodeRequestLine(`{"id":1,"conn":0,"method":"$ping","params":{}}`).ok).toBe(true);
    expect(decodeRequestLine(`{"id":1,"conn":1,"method":"$ping","params":{}}`)).toMatchObject({
      ok: false,
      code: "unknown-method",
    });
  });
  it("answers the way the sidecar does", () => {
    expect(decodeRequestLine(`{"id":5,"conn":1,"meth`)).toEqual({
      ok: false,
      code: "bad-frame",
      id: 5,
    });
    expect(decodeRequestLine(`not json`)).toEqual({ ok: false, code: "bad-frame", id: null });
    expect(decodeRequestLine(`{"id":6,"conn":1,"method":"nope","params":{}}`)).toMatchObject({
      code: "unknown-method",
      id: 6,
    });
    expect(
      decodeRequestLine(`{"id":7,"conn":1,"method":"read","params":{"id":"x"}}`),
    ).toMatchObject({
      code: "bad-params",
      id: 7,
    });
    expect(decodeRequestLine(`{"id":8,"conn":1,"method":"list","params":{},"x":1}`)).toMatchObject({
      code: "bad-frame",
      id: 8,
    });
    expect(
      decodeRequestLine(`{"id":9,"conn":1,"method":"list","params":{}}`, {
        ...DEFAULT_LIMITS,
        maxFrameBytes: 10,
      }),
    ).toMatchObject({ code: "too-large", id: 9 });
  });
});

describe("sidecar frames", () => {
  it("parses each frame kind and rejects malformed ones", () => {
    expect(
      decodeSidecarFrame(`{"t":"res","id":1,"conn":1,"ok":true,"result":null}`),
    ).not.toBeNull();
    expect(
      decodeSidecarFrame(
        `{"t":"res","id":null,"conn":null,"ok":false,"error":{"code":"bad-frame","message":"x"}}`,
      ),
    ).not.toBeNull();
    expect(decodeSidecarFrame(`{"t":"evt","cause":0,"event":{"kind":"reset"}}`)).not.toBeNull();
    expect(
      decodeSidecarFrame(`{"t":"progress","id":1,"conn":1,"handled":1,"total":2}`),
    ).not.toBeNull();
    expect(decodeSidecarFrame(`{"t":"status","vault":"ok","watcher":"ok"}`)).not.toBeNull();
    expect(decodeSidecarFrame(`{"t":"res","id":1,"conn":1,"ok":true}`)).toBeNull();
    expect(decodeSidecarFrame(`{"t":"zzz"}`)).toBeNull();
    expect(decodeSidecarFrame(`oops`)).toBeNull();
  });
});

// The shared, language-neutral corpus (docs/SIDECAR.md section 13.1). The Rust side runs the
// same files; both must agree.
const fixtureRoot = join(fileURLToPath(new URL("../../../fixtures/sidecar", import.meta.url)));
const validDir = join(fixtureRoot, "frames", "valid");
const invalidDir = join(fixtureRoot, "frames", "invalid");

describe.skipIf(!existsSync(validDir))("shared frame fixtures (valid)", () => {
  const files = existsSync(validDir)
    ? readdirSync(validDir).filter((f) => f.endsWith(".json"))
    : [];
  it("has fixtures", () => {
    expect(files.length).toBeGreaterThan(0);
  });
  for (const file of files) {
    it(`${file} parses and serializes back to the same JSON`, () => {
      const { direction, frame } = JSON.parse(readFileSync(join(validDir, file), "utf8")) as {
        direction: "to-sidecar" | "from-sidecar";
        frame: unknown;
      };
      const json = JSON.stringify(frame);
      if (direction === "to-sidecar") {
        const decoded = decodeRequestLine(json);
        expect(decoded.ok).toBe(true);
        if (decoded.ok) {
          const again = encodeRequest(decoded.frame);
          expect(JSON.parse(again)).toEqual(frame);
          expect(again.startsWith(`{"id":${decoded.frame.id},`)).toBe(true);
        }
      } else {
        const decoded = decodeSidecarFrame(json);
        expect(decoded).not.toBeNull();
        expect(JSON.parse(JSON.stringify(decoded))).toEqual(frame);
      }
    });
  }
});

describe.skipIf(!existsSync(invalidDir))("shared frame fixtures (invalid)", () => {
  const files = existsSync(invalidDir)
    ? readdirSync(invalidDir).filter((f) => f.endsWith(".ndjson"))
    : [];
  for (const file of files) {
    it(`${file} is rejected with the expected code`, () => {
      const expected = JSON.parse(
        readFileSync(join(invalidDir, file.replace(/\.ndjson$/, ".expect.json")), "utf8"),
      ) as { code: string; id: number | null };
      const line = readFileSync(join(invalidDir, file), "utf8").replace(/\r?\n$/, "");
      const decoded = decodeRequestLine(line);
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) expect({ code: decoded.code, id: decoded.id }).toEqual(expected);
    });
  }
});
