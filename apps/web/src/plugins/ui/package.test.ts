import { describe, expect, it } from "vitest";
import { crc32, writeZip } from "@postapad/core";
import { PackageError, readPackage } from "./package";
import { buildTestPackage } from "./package.test-util";

const enc = new TextEncoder();

/** A one-entry zip whose data is DEFLATE-compressed, the way zip tools write it. */
async function deflateZip(name: string, text: string): Promise<Uint8Array> {
  const data = enc.encode(text);
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("deflate-raw"));
  const packed = new Uint8Array(await new Response(stream).arrayBuffer());
  const n = enc.encode(name);
  const out = new Uint8Array(30 + n.length + packed.length + 46 + n.length + 22);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(8, 8, true);
  v.setUint32(14, crc32(data), true);
  v.setUint32(18, packed.length, true);
  v.setUint32(22, data.length, true);
  v.setUint16(26, n.length, true);
  out.set(n, 30);
  out.set(packed, 30 + n.length);
  const c = 30 + n.length + packed.length;
  v.setUint32(c, 0x02014b50, true);
  v.setUint16(c + 10, 8, true);
  v.setUint32(c + 16, crc32(data), true);
  v.setUint32(c + 20, packed.length, true);
  v.setUint32(c + 24, data.length, true);
  v.setUint16(c + 28, n.length, true);
  out.set(n, c + 46);
  const e = c + 46 + n.length;
  v.setUint32(e, 0x06054b50, true);
  v.setUint16(e + 8, 1, true);
  v.setUint16(e + 10, 1, true);
  v.setUint32(e + 12, 46 + n.length, true);
  v.setUint32(e + 16, c, true);
  return out;
}

const reason = async (bytes: Uint8Array): Promise<string> => {
  try {
    await readPackage(bytes);
    return "ok";
  } catch (e) {
    return e instanceof PackageError ? e.reason : "other";
  }
};

describe("readPackage", () => {
  it("separates the manifest and the signature from the bundle files and hashes the package", async () => {
    const p = await buildTestPackage({ extra: [{ name: "LICENSE", data: enc.encode("MIT") }] });
    const pkg = await readPackage(p.bytes);
    expect(pkg.manifest).toEqual(p.manifest);
    expect(pkg.signature).toBeNull();
    expect([...pkg.files.keys()].sort()).toEqual(["LICENSE", "main.js"]);
    expect(pkg.size).toBe(p.bytes.length);
    expect(pkg.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("inflates DEFLATE entries", async () => {
    const zip = await deflateZip("manifest.json", '{"hello":"world"}'.repeat(50));
    const pkg = await readPackage(zip);
    expect(new TextDecoder().decode(pkg.manifest).startsWith('{"hello"')).toBe(true);
  });

  it("refuses what is not a plugin package", async () => {
    expect(await reason(enc.encode("not a zip at all, just text"))).toBe("not-zip");
    expect(await reason(writeZip([{ name: "main.js", data: enc.encode("x") }]))).toBe(
      "no-manifest",
    );
  });

  it("refuses path tricks and duplicate names", async () => {
    const m = { name: "manifest.json", data: enc.encode("{}") };
    for (const bad of ["../evil.js", "/abs.js", "a\\b.js", "a/../b.js"]) {
      expect(await reason(writeZip([m, { name: bad, data: enc.encode("x") }]))).toBe("bad-path");
    }
    expect(await reason(writeZip([m, m]))).toBe("duplicate");
  });

  it("refuses a damaged entry (CRC) and too many entries", async () => {
    const p = await buildTestPackage();
    const damaged = p.bytes.slice();
    const at = new TextDecoder("latin1").decode(damaged).indexOf("export function");
    damaged.fill(0x7a, at, at + 1); // change one byte inside main.js
    expect(await reason(damaged)).toBe("corrupt");
    const many = Array.from({ length: 300 }, (_, i) => ({
      name: `f${String(i)}.js`,
      data: enc.encode("x"),
    }));
    expect(await reason(writeZip(many))).toBe("too-large");
  });
});
