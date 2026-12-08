import { describe, expect, it } from "vitest";
import { MemoryLocks } from "./shims";

describe("MemoryLocks", () => {
  it("refuses to steal a lock instead of queueing forever", async () => {
    await expect(
      new MemoryLocks().request("a", { steal: true }, () => undefined),
    ).rejects.toMatchObject({ name: "NotSupportedError" });
  });

  it("drops a queued request when its signal aborts, and the next one goes on", async () => {
    const locks = new MemoryLocks();
    let release!: () => void;
    const held = locks.request("a", () => new Promise<void>((r) => (release = r)));
    const ctl = new AbortController();
    const waiting = locks.request("a", { signal: ctl.signal }, () => "never");
    const after = locks.request("a", () => "after");
    ctl.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    release();
    await held;
    await expect(after).resolves.toBe("after");
  });

  it("rejects at once when the signal is already aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(
      new MemoryLocks().request("a", { signal: ctl.signal }, () => 1),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
