import { describe, expect, it } from "vitest";
import { crc32, writeZip } from "@postapad/core";
import { readZipArchive, ZipReadError } from "./zipRead";

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** A one-entry archive with a DEFLATE entry (central directory sizes only, as many tools write). */
async function deflateZip(name: string, data: Uint8Array): Promise<Uint8Array> {
  const packed = await deflateRaw(data);
  const nameBytes = new TextEncoder().encode(name);
  const local = new Uint8Array(30 + nameBytes.length + packed.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(8, 8, true);
  lv.setUint32(14, crc32(data), true);
  lv.setUint32(18, packed.length, true);
  lv.setUint32(22, data.length, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  local.set(packed, 30 + nameBytes.length);
  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(10, 8, true);
  cv.setUint32(16, crc32(data), true);
  cv.setUint32(20, packed.length, true);
  cv.setUint32(24, data.length, true);
  cv.setUint16(28, nameBytes.length, true);
  central.set(nameBytes, 46);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length, true);
  return Uint8Array.from([...local, ...central, ...end]);
}

describe("readZipArchive", () => {
  it("reads DEFLATE entries", async () => {
    const text = new TextEncoder().encode("노트 ".repeat(500));
    const [e] = await readZipArchive(await deflateZip("a/b.md", text));
    expect(e?.name).toBe("a/b.md");
    expect(e?.data).toEqual(text);
  });

  it("reads STORE entries and skips folders", async () => {
    const zip = writeZip([{ name: "x.txt", data: new Uint8Array([1, 2, 3]) }]);
    const entries = await readZipArchive(zip);
    expect(entries.map((e) => e.name)).toEqual(["x.txt"]);
  });

  it("refuses an archive over the size budget", async () => {
    const zip = writeZip([{ name: "x.txt", data: new Uint8Array(100) }]);
    await expect(readZipArchive(zip, { left: 10 })).rejects.toMatchObject({ reason: "too-large" });
  });

  it("refuses something that is not a ZIP", async () => {
    await expect(readZipArchive(new Uint8Array(40))).rejects.toBeInstanceOf(ZipReadError);
  });
});

describe("readZipArchive options", () => {
  const one = (name: string) => writeZip([{ name, data: new TextEncoder().encode("x") }]);

  it("refuses more entries than `maxEntries`", async () => {
    const many = writeZip(
      Array.from({ length: 5 }, (_, i) => ({ name: `f${String(i)}`, data: new Uint8Array(1) })),
    );
    await expect(readZipArchive(many, undefined, { maxEntries: 4 })).rejects.toMatchObject({
      reason: "too-large",
    });
    expect(await readZipArchive(many, undefined, { maxEntries: 5 })).toHaveLength(5);
  });

  it("keeps a backslash in a name when names are literal, and turns it into / otherwise", async () => {
    expect((await readZipArchive(one("a\\b.md")))[0]!.name).toBe("a/b.md");
    expect((await readZipArchive(one("a\\b.md"), undefined, { literalNames: true }))[0]!.name).toBe(
      "a\\b.md",
    );
  });

  it("refuses a name that is not UTF-8 when names are literal, and reads it leniently otherwise", async () => {
    const zip = one("abc");
    // Turn the name into the bytes 0xC3 0x28 (invalid UTF-8) in the local and the central header.
    const bad = zip.slice();
    for (let i = 0; i + 3 <= bad.length; i++) {
      if (bad[i] === 0x61 && bad[i + 1] === 0x62 && bad[i + 2] === 0x63) {
        bad[i] = 0xc3;
        bad[i + 1] = 0x28;
        bad[i + 2] = 0x20;
      }
    }
    await expect(readZipArchive(bad, undefined, { literalNames: true })).rejects.toMatchObject({
      reason: "bad-name",
    });
    expect(await readZipArchive(bad)).toHaveLength(1);
    expect(new ZipReadError("bad-name").reason).toBe("bad-name");
  });
});

describe("inflate into one buffer", () => {
  it("round-trips a large compressible entry byte for byte", async () => {
    const data = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7) % 251);
    const entries = await readZipArchive(await deflateZip("big.bin", data));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.data).toEqual(data);
  });

  it("refuses an entry whose data is larger than its declared size", async () => {
    const data = new Uint8Array(4096).fill(7);
    const zip = await deflateZip("a.bin", data);
    // Central directory declares a smaller uncompressed size than the stream really holds.
    const v = new DataView(zip.buffer);
    let p = zip.length - 22;
    while (v.getUint32(p, true) !== 0x06054b50) p--;
    const central = v.getUint32(p + 16, true);
    v.setUint32(central + 24, 100, true);
    await expect(readZipArchive(zip)).rejects.toMatchObject({ reason: "too-large" });
  });
});
