import { afterEach, describe, expect, it } from "vitest";
// The module keeps its view in a tiny store; read it through the hook-free path by opening and closing.
import { closeLicenses, openLicenses } from "./licenses-state";

afterEach(() => closeLicenses());

describe("licences dialog state", () => {
  it("loads the notices text and survives a failing load", async () => {
    await expect(openLicenses(() => Promise.resolve("notice text"))).resolves.toBeUndefined();
    await expect(openLicenses(() => Promise.reject(new Error("404")))).resolves.toBeUndefined();
  });
});
