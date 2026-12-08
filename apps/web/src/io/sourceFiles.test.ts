import { describe, expect, it } from "vitest";
import { MAX_ENEX_BYTES } from "@postapad/core";
import { readSourceFiles } from "./sourceFiles";
import { MAX_ARCHIVE_BYTES, ZipReadError } from "./zipRead";

/** A File that reports `size` but throws when its bytes are read: the size check must come first. */
function bigFile(name: string, size: number, readable = false): File {
  const f = new File(["x"], name);
  Object.defineProperty(f, "size", { value: size });
  f.arrayBuffer = () =>
    readable ? Promise.resolve(new ArrayBuffer(1)) : Promise.reject(new Error("must not be read"));
  return f;
}

describe("readSourceFiles size checks", () => {
  it("refuses an oversized archive before reading it", async () => {
    await expect(
      readSourceFiles([bigFile("v.zip", MAX_ARCHIVE_BYTES + 1)], "zip"),
    ).rejects.toBeInstanceOf(ZipReadError);
    await expect(
      readSourceFiles([bigFile("v.zip", MAX_ARCHIVE_BYTES + 1)], "zip"),
    ).rejects.toMatchObject({ reason: "too-large" });
  });

  it("refuses an oversized ENEX file before reading it", async () => {
    await expect(
      readSourceFiles([bigFile("all.enex", MAX_ENEX_BYTES + 1)], "enex"),
    ).rejects.toMatchObject({ reason: "too-large" });
  });

  it("refuses picks whose sizes together pass the budget", async () => {
    const half = Math.floor(MAX_ARCHIVE_BYTES / 2) + 1;
    await expect(
      readSourceFiles([bigFile("a.md", half, true), bigFile("b.md", half, true)], "md"),
    ).rejects.toMatchObject({ reason: "too-large" });
  });
});
