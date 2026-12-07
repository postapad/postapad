import { describe, expect, it } from "vitest";
import { canConfirmAgy, normalizeAgyStatus, readAgyStatus } from "./agy-state";

const base = { enabled: true, available: true, name: "agy" };

describe("agy bridge on older shells", () => {
  const old = {
    status: () => Promise.resolve({ ...base }),
    choose: () => Promise.resolve({ ...base }),
  };

  it("falls back to status() when check is missing, and shows no version gate", async () => {
    const v = await readAgyStatus(old, "check");
    expect(v).toMatchObject({
      enabled: true,
      available: true,
      version: null,
      confirmed: true,
      gated: false,
    });
    expect(v.checkedVersion).toBe("");
  });

  it("offers no confirm button without confirm()", () => {
    expect(canConfirmAgy(old)).toBe(false);
    expect(canConfirmAgy(undefined)).toBe(false);
    expect(canConfirmAgy({ ...old, confirm: () => Promise.resolve({}) })).toBe(true);
  });

  it("uses check() on a current shell and keeps its gate", async () => {
    const full = {
      ...old,
      check: () =>
        Promise.resolve({ ...base, version: "1.0.0", checkedVersion: "1.0.0", confirmed: false }),
    };
    expect(await readAgyStatus(full, "check")).toMatchObject({
      version: "1.0.0",
      confirmed: false,
      gated: true,
    });
  });

  it("treats a non-boolean confirmed as no gate", () => {
    expect(normalizeAgyStatus({ ...base, confirmed: "yes", version: "1" }).gated).toBe(false);
  });
});
