import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKeyRegistry, type KeyCrypto } from "./keys";

// A fake keychain: reversible, but the stored bytes do not contain the plain text.
const fakeCrypto = (available = true): KeyCrypto => ({
  available: () => available,
  encrypt: (p) => Buffer.from([...Buffer.from(p)].map((b) => b ^ 0x5a)),
  decrypt: (d) => Buffer.from([...d].map((b) => b ^ 0x5a)).toString("utf8"),
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pp-keys-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("key registry", () => {
  it("round-trips a key through a new instance and never stores the plain text", () => {
    const file = join(dir, "ai-keys.json");
    const a = createKeyRegistry({ file, crypto: fakeCrypto() });
    expect(a.has("p")).toBe(false);
    a.set("p", "sk-secret-value-123", "https://a.example");
    expect(readFileSync(file, "utf8")).not.toContain("sk-secret-value-123");
    const b = createKeyRegistry({ file, crypto: fakeCrypto() });
    expect(b.has("p")).toBe(true);
    expect(b.read("p", "https://a.example")).toBe("sk-secret-value-123");
    b.remove("p");
    expect(createKeyRegistry({ file, crypto: fakeCrypto() }).has("p")).toBe(false);
  });

  it("leaves no temporary files and does not expose a getter", () => {
    const r = createKeyRegistry({ file: join(dir, "k.json"), crypto: fakeCrypto() });
    r.set("p", "abcdefgh", "https://a.example");
    expect(readdirSync(dir)).toEqual(["k.json"]);
    expect(Object.keys(r).sort()).toEqual(["has", "read", "remove", "set"]);
  });

  it("refuses to store when the keychain is unavailable, and keeps earlier keys", () => {
    const file = join(dir, "k.json");
    createKeyRegistry({ file, crypto: fakeCrypto() }).set("p", "abcdefgh", "https://a.example");
    const r = createKeyRegistry({ file, crypto: fakeCrypto(false) });
    expect(() => {
      r.set("q", "abcdefgh", "https://a.example");
    }).toThrow("keychain-unavailable");
    expect(r.has("q")).toBe(false);
    expect(r.read("p", "https://a.example")).toBeNull();
    expect(r.has("p")).toBe(true);
  });

  it("rejects bad ids and keys, and survives a corrupt file", () => {
    const file = join(dir, "k.json");
    writeFileSync(file, "{not json");
    const r = createKeyRegistry({ file, crypto: fakeCrypto() });
    expect(r.has("p")).toBe(false);
    expect(() => {
      r.set("Bad Id", "abcdefgh", "https://a.example");
    }).toThrow("invalid-key");
    expect(() => {
      r.set("p", "has space", "https://a.example");
    }).toThrow("invalid-key");
    r.set("p", "abcdefgh", "https://a.example");
    expect(r.read("p", "https://a.example")).toBe("abcdefgh");
    // The damaged file is kept aside, never deleted.
    const aside = readdirSync(dir).filter((n) => n.startsWith("ai-keys.damaged-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]!), "utf8")).toBe("{not json");
  });

  it("refuses every write while the file exists but cannot be read, and recovers once it can", () => {
    const file = join(dir, "k.json");
    // A directory in the file's place reads with an error other than "missing" (like a lock held by a scanner).
    mkdirSync(file);
    const r = createKeyRegistry({ file, crypto: fakeCrypto() });
    expect(r.has("p")).toBe(false);
    expect(r.read("p", "https://a.example")).toBeNull();
    expect(() => {
      r.set("p", "abcdefgh", "https://a.example");
    }).toThrow("store-unreadable");
    expect(() => {
      r.remove("p");
    }).toThrow("store-unreadable");
    expect(readdirSync(dir)).toEqual(["k.json"]);
    // The failed read was not cached: once the file is readable, the stored keys are there and writes keep them.
    rmSync(file, { recursive: true });
    createKeyRegistry({ file, crypto: fakeCrypto() }).set("q", "abcdefgh", "https://a.example");
    r.set("p", "ijklmnop", "https://a.example");
    expect(createKeyRegistry({ file, crypto: fakeCrypto() }).read("q", "https://a.example")).toBe(
      "abcdefgh",
    );
  });

  it("hands a key out only for the origin it was set for", () => {
    const r = createKeyRegistry({ file: join(dir, "k.json"), crypto: fakeCrypto() });
    r.set("p", "abcdefgh", "https://a.example");
    expect(r.read("p", "https://evil.example")).toBeNull();
    expect(r.read("p", "https://a.example")).toBe("abcdefgh");
    r.set("p", "abcdefgh", "https://b.example");
    expect(r.read("p", "https://a.example")).toBeNull();
  });

  it("does not treat prototype names as stored ids", () => {
    const r = createKeyRegistry({ file: join(dir, "k.json"), crypto: fakeCrypto() });
    expect(r.has("constructor")).toBe(false);
    expect(r.read("constructor", "https://a.example")).toBeNull();
  });
});
