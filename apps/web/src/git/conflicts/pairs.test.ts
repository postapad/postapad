import { describe, expect, it, vi } from "vitest";
import {
  clearConflictPair,
  getConflictPairs,
  setConflictPairClearer,
  setConflictPairs,
} from "./pairs";

describe("conflict pairs", () => {
  it("keeps ids upper case and clears one pair, also in the stored state", async () => {
    const clearer = vi.fn(() => Promise.resolve());
    setConflictPairClearer(clearer);
    setConflictPairs({ aaa: "bbb", ccc: "ddd" });
    expect(getConflictPairs()).toEqual({ AAA: "BBB", CCC: "DDD" });
    await clearConflictPair("aaa");
    expect(getConflictPairs()).toEqual({ CCC: "DDD" });
    expect(clearer).toHaveBeenCalledWith("AAA");
    setConflictPairClearer(() => Promise.reject(new Error("storage")));
    await clearConflictPair("ccc"); // a failed store write is not an error for the user
    expect(getConflictPairs()).toEqual({});
    setConflictPairClearer(null);
    setConflictPairs(undefined);
  });
});
