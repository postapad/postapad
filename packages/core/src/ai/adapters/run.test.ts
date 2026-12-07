import { describe, expect, it } from "vitest";
import { AI_NETWORK, AiError } from "../errors";
import type { AiChatRequest, AiProvider, AiProviderConfig, AiStreamEvent } from "../types";
import { chatWithRetry, runWithRetry, type RetryDeps } from "./run";

function fakeClock(random = 1): RetryDeps & { waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    random: () => random,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  };
}
const signal = () => new AbortController().signal;

describe("runWithRetry", () => {
  it("retries retryable errors with growing backoff, then succeeds", async () => {
    const clock = fakeClock(0);
    let n = 0;
    const r = await runWithRetry(
      () => {
        if (n++ < 2) return Promise.reject(new AiError("overloaded", "busy"));
        return Promise.resolve("ok");
      },
      clock,
      signal(),
    );
    expect(r).toBe("ok");
    expect(clock.waits).toEqual([500, 2000]);
  });
  it("gives up after the maximum number of retries", async () => {
    const clock = fakeClock();
    let n = 0;
    await expect(
      runWithRetry(
        () => {
          n++;
          return Promise.reject(new AiError("network", "down"));
        },
        clock,
        signal(),
      ),
    ).rejects.toMatchObject({ kind: "network" });
    expect(n).toBe(AI_NETWORK.maxRetries + 1);
  });
  it("does not retry other errors or errors after output", async () => {
    const clock = fakeClock();
    let n = 0;
    await expect(
      runWithRetry(() => (n++, Promise.reject(new AiError("auth", "no"))), clock, signal()),
    ).rejects.toMatchObject({ kind: "auth" });
    await expect(
      runWithRetry(
        () => (n++, Promise.reject(new AiError("network", "cut", { afterOutput: true }))),
        clock,
        signal(),
      ),
    ).rejects.toMatchObject({ kind: "network" });
    expect(n).toBe(2);
    expect(clock.waits).toEqual([]);
  });
  it("honours Retry-After and refuses a longer one", async () => {
    const clock = fakeClock();
    let n = 0;
    await runWithRetry(
      () =>
        n++ === 0
          ? Promise.reject(new AiError("rate-limit", "slow", { retryAfterMs: 7000 }))
          : Promise.resolve(1),
      clock,
      signal(),
    );
    expect(clock.waits).toEqual([7000]);
    await expect(
      runWithRetry(
        () => Promise.reject(new AiError("rate-limit", "slow", { retryAfterMs: 120_000 })),
        clock,
        signal(),
      ),
    ).rejects.toMatchObject({ kind: "rate-limit" });
  });
  it("turns an abort during the wait into aborted", async () => {
    const ac = new AbortController();
    const deps: RetryDeps = {
      random: () => 1,
      sleep: () => {
        ac.abort();
        return Promise.resolve();
      },
    };
    let n = 0;
    await expect(
      runWithRetry(() => (n++, Promise.reject(new AiError("timeout", "t"))), deps, ac.signal),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(n).toBe(1);
  });
});

describe("chatWithRetry", () => {
  const config = { id: "p" } as AiProviderConfig;
  const req = {} as AiChatRequest;
  it("forwards one start event across attempts", async () => {
    let n = 0;
    const provider: AiProvider = {
      config,
      listModels: () => Promise.resolve([]),
      chat: (_r, _s, onEvent) => {
        onEvent({ type: "start", model: "m" });
        if (n++ === 0) return Promise.reject(new AiError("overloaded", "busy"));
        onEvent({ type: "text", text: "hi" });
        return Promise.resolve({ model: "m", text: "hi", thinking: "", stop: "end", usage: null });
      },
    };
    const events: AiStreamEvent[] = [];
    const res = await chatWithRetry(provider, req, signal(), (e) => events.push(e), fakeClock());
    expect(res.text).toBe("hi");
    expect(events.map((e) => e.type)).toEqual(["start", "text"]);
  });
});
