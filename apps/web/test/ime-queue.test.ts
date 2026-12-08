import { describe, expect, it, vi } from "vitest";
import { ImeQueue } from "../src/editor/collab/ime-queue";

describe("ImeQueue", () => {
  it("keeps arrival order and holds everything while composing", () => {
    let composing = true;
    const q = new ImeQueue(() => composing);
    const seen: number[] = [];
    q.run(() => seen.push(1));
    q.run(() => seen.push(2));
    expect(seen).toEqual([]);
    expect(q.size).toBe(2);
    composing = false;
    q.drain();
    expect(seen).toEqual([1, 2]);
  });

  it("an item that throws does not keep the items behind it waiting", () => {
    let composing = true;
    const q = new ImeQueue(() => composing);
    const seen: string[] = [];
    q.run(() => seen.push("a"));
    q.run(() => {
      throw new Error("damaged frame");
    });
    q.run(() => seen.push("c"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    composing = false;
    q.drain();
    expect(seen).toEqual(["a", "c"]);
    expect(q.size).toBe(0);
    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  });
});
