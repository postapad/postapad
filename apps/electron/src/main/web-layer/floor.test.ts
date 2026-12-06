import { describe, expect, it } from "vitest";
import { isOffered, maxVersion, offerRefusal } from "./floor";

const ctx = { floor: "1.2.0", running: "1.1.0", embedded: "1.0.0", failed: ["1.3.0+aaaaaaaaaaaa"] };

describe("offer floor", () => {
  it("offers only versions strictly above floor, running and embedded", () => {
    expect(isOffered({ id: "1.3.0+bbbbbbbbbbbb", version: "1.3.0" }, ctx)).toBe(true);
    expect(offerRefusal({ id: "x", version: "1.2.0" }, ctx)).toBe("same");
    expect(offerRefusal({ id: "x", version: "1.1.5" }, ctx)).toBe("downgrade");
    expect(offerRefusal({ id: "x", version: "1.2.1" }, { ...ctx, running: "1.2.1" })).toBe("same");
    expect(offerRefusal({ id: "x", version: "1.2.1" }, { ...ctx, embedded: "2.0.0" })).toBe(
      "downgrade",
    );
  });

  it("never offers a failed id again, nor an unreadable version", () => {
    expect(offerRefusal({ id: "1.3.0+aaaaaaaaaaaa", version: "1.3.0" }, ctx)).toBe("failed");
    expect(offerRefusal({ id: "x", version: "2.0.0-rc.1" }, ctx)).toBe("bad-version");
    expect(offerRefusal({ id: "x", version: "9.0.0" }, { ...ctx, floor: "?" })).toBe("downgrade");
  });

  it("raises, never lowers", () => {
    expect(maxVersion("1.2.0", "1.10.0")).toBe("1.10.0");
    expect(maxVersion("2.0.0", "1.10.0")).toBe("2.0.0");
    expect(maxVersion("bad", "1.0.0")).toBe("1.0.0");
  });
});
