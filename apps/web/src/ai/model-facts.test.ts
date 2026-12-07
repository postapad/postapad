import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiProvider } from "@postapad/core";
import { clearModelFacts, modelContext } from "./model-facts";

const provider = (delayMs: number, contextLength: number | null): AiProvider =>
  ({
    config: { id: "p", kind: "ollama", baseUrl: "http://localhost:11434" },
    listModels: () =>
      new Promise((r) => setTimeout(() => r([{ id: "m", contextLength }]), delayMs)),
  }) as unknown as AiProvider;

afterEach(clearModelFacts);

describe("modelContext", () => {
  it("gives the same answer for a fast and a slow server", async () => {
    vi.useFakeTimers();
    try {
      const fast = modelContext(provider(0, 8192), "m");
      await vi.advanceTimersByTimeAsync(1);
      const fastAnswer = await fast;
      clearModelFacts();
      const slow = modelContext(provider(60_000, 8192), "m");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await slow).toBe(fastAnswer);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks once and keeps a known answer; an unknown one is asked again", async () => {
    let calls = 0;
    const p = {
      config: { id: "q", kind: "ollama", baseUrl: "http://localhost:11434" },
      listModels: () => {
        calls++;
        return Promise.resolve([{ id: "m", contextLength: calls === 1 ? null : 4096 }]);
      },
    } as unknown as AiProvider;
    expect(await modelContext(p, "m")).toBeNull();
    expect(await modelContext(p, "m")).toBe(4096);
    expect(await modelContext(p, "m")).toBe(4096);
    expect(calls).toBe(2);
  });
});
