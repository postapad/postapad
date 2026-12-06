import { afterEach, describe, expect, it, vi } from "vitest";
import { profileFileSlug } from "../src/io/exportPlan";
import { deleteOpfsBlobStore } from "../src/storage/blob-store";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("profileFileSlug", () => {
  it("cuts by code point, never inside a surrogate pair", () => {
    const slug = profileFileSlug("\u{1D49C}".repeat(60)); // an astral letter
    expect(Array.from(slug)).toHaveLength(40);
    expect(slug).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
  it("does not end on a dash after cutting", () => {
    expect(profileFileSlug("a".repeat(39) + " b")).toBe("a".repeat(39));
  });
});

describe("deleteOpfsBlobStore", () => {
  const stub = (removeEntry: () => Promise<void>): void => {
    vi.stubGlobal("navigator", {
      storage: { getDirectory: () => Promise.resolve({ removeEntry }) },
    });
  };
  it("accepts a missing directory and a browser without OPFS", async () => {
    stub(() => Promise.reject(new DOMException("gone", "NotFoundError")));
    await expect(deleteOpfsBlobStore("x")).resolves.toBeUndefined();
    vi.stubGlobal("navigator", { storage: {} });
    await expect(deleteOpfsBlobStore("x")).resolves.toBeUndefined();
  });
  it("reports any other failure instead of pretending the files are gone", async () => {
    stub(() => Promise.reject(new DOMException("locked", "NoModificationAllowedError")));
    await expect(deleteOpfsBlobStore("x")).rejects.toThrow("locked");
  });
});
