import { describe, expect, it } from "vitest";
import { classifyOpenError } from "./idb-backend";

const named = (name: string) => ({ name });

describe("classifyOpenError", () => {
  it("a newer schema version is VersionError", () => {
    expect(classifyOpenError(named("VersionError"))).toBe("newer-version");
  });
  it("a full quota is recognised on the request error", () => {
    expect(classifyOpenError(named("QuotaExceededError"))).toBe("storage-full");
  });
  it("a full quota is recognised on the aborted upgrade transaction", () => {
    expect(classifyOpenError(named("AbortError"), named("QuotaExceededError"))).toBe(
      "storage-full",
    );
    expect(classifyOpenError(null, named("QuotaExceededError"))).toBe("storage-full");
  });
  it("anything else is other", () => {
    expect(classifyOpenError(named("UnknownError"))).toBe("other");
    expect(classifyOpenError(named("AbortError"), null)).toBe("other");
    expect(classifyOpenError(undefined)).toBe("other");
    expect(classifyOpenError(new Error("x"))).toBe("other");
  });
  it("a version error wins over a quota error", () => {
    expect(classifyOpenError(named("VersionError"), named("QuotaExceededError"))).toBe(
      "newer-version",
    );
  });
});
