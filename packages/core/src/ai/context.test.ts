import { describe, expect, it } from "vitest";
import {
  AUTO_CONTEXT_DEFAULT,
  autoNumCtx,
  contextWindow,
  estimateTokens,
  fitChars,
  fitInRoom,
  inputRoom,
  requestTimeouts,
  roomChars,
  splitForRoom,
} from "./context";

describe("token estimate", () => {
  it("counts Hangul as more tokens than Latin text, rounding up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("abcdefghij")).toBe(4); // 10 * 0.35
    expect(estimateTokens("가나다라")).toBe(3); // 4 * 0.75
    expect(estimateTokens("日本語のテキスト")).toBe(6);
  });

  it("stays above what real tokenizers counted for Korean and English notes", () => {
    // Measured with Ollama's prompt_eval_count: 2000 English characters -> 400 tokens, 2000 Korean -> 1035.
    const en = "The quick brown fox jumps over the lazy dog. ".repeat(45).slice(0, 2000);
    const ko = "오늘은 회의록을 정리하고 다음 주 일정을 확인했어요. ".repeat(70).slice(0, 2000);
    expect(estimateTokens(en)).toBeGreaterThanOrEqual(400);
    expect(estimateTokens(ko)).toBeGreaterThanOrEqual(1035);
  });

  it("fits the longest start of a text in a number of tokens", () => {
    expect(fitChars("abcdefghij", 100)).toBe(10);
    expect(fitChars("abcdefghij", 1)).toBe(2); // 2 * 0.35 <= 1 < 3 * 0.35
    expect(fitChars("가나다", 1.5)).toBe(2);
    expect(fitChars("abc", 0)).toBe(0);
  });
});

describe("context window", () => {
  it("uses the explicit context length first", () => {
    expect(contextWindow("ollama", { contextLength: 4096 }, 262_144)).toBe(4096);
    expect(contextWindow("anthropic", { contextLength: 4096 }, 200_000)).toBe(4096);
  });

  it("caps Ollama's automatic window by the provider maximum and the model", () => {
    expect(contextWindow("ollama", {}, 1_048_576)).toBe(AUTO_CONTEXT_DEFAULT);
    expect(contextWindow("ollama", { autoContextMax: 131_072 }, 1_048_576)).toBe(131_072);
    expect(contextWindow("ollama", {}, 8_192)).toBe(8_192);
    expect(contextWindow("ollama", {}, null)).toBe(AUTO_CONTEXT_DEFAULT);
  });

  it("uses the model's reported context for other servers, or nothing", () => {
    expect(contextWindow("anthropic", {}, 200_000)).toBe(200_000);
    expect(contextWindow("openai-compatible", {}, null)).toBeNull();
  });
});

describe("input room", () => {
  it("leaves the answer, the fixed prompt and overhead out of the window", () => {
    const room = inputRoom("anthropic", {}, 200_000, "abcdefghij", 400_000);
    expect(room).toEqual({ tokens: 200_000 - 16_384 - 4 - 64, chars: null });
    // A small window keeps half for the answer.
    expect(inputRoom("ollama", { contextLength: 8192 }, null, "", 24_000).tokens).toBe(
      8192 - 4096 - 64,
    );
    expect(
      inputRoom("ollama", { contextLength: 8192, maxOutputTokens: 1000 }, null, "", 0).tokens,
    ).toBe(8192 - 1000 - 64);
  });

  it("lets the user's character limit win and falls back when the window is unknown", () => {
    expect(inputRoom("ollama", { inputChars: 5000 }, 262_144, "", 24_000)).toEqual({
      tokens: null,
      chars: 5000,
    });
    expect(inputRoom("openai-compatible", {}, null, "", 24_000)).toEqual({
      tokens: null,
      chars: 24_000,
    });
  });

  it("fits a text and converts room to characters for reading budgets", () => {
    expect(fitInRoom("x".repeat(100), { tokens: null, chars: 30 })).toBe(30);
    expect(fitInRoom("x".repeat(100), { tokens: 7, chars: null })).toBe(20);
    expect(fitInRoom("x".repeat(100), { tokens: null, chars: null })).toBe(100);
    expect(roomChars({ tokens: 1000, chars: null })).toBe(1750);
    expect(roomChars({ tokens: null, chars: 3000 })).toBe(3000);
  });
});

describe("automatic num_ctx", () => {
  it("rounds prompt plus answer room up to a multiple of 8192", () => {
    expect(autoNumCtx(10, {}, null, null)).toBe(24_576);
    expect(autoNumCtx(30_000, {}, 262_144, null)).toBe(49_152);
    expect(autoNumCtx(10, { maxOutputTokens: 100 }, null, null)).toBe(8_192);
  });

  it("never goes over the provider maximum or the model's context", () => {
    expect(autoNumCtx(500_000, {}, 262_144, null)).toBe(65_536);
    expect(autoNumCtx(500_000, { autoContextMax: 200_000 }, 262_144, null)).toBe(200_000);
    expect(autoNumCtx(500_000, {}, 4_096, null)).toBe(4_096);
  });

  it("reuses the loaded window when it is large enough, and plans for the hint", () => {
    expect(autoNumCtx(10, {}, null, 262_144)).toBe(262_144);
    expect(autoNumCtx(10, {}, null, 16_384)).toBe(24_576);
    expect(autoNumCtx(10, {}, null, null, 20_000)).toBe(40_960);
  });
});

describe("splitting a long text", () => {
  const section = (n: number): string => `## Part ${n}\n\n${"Some words here. ".repeat(40)}\n\n`;

  it("gives the text back exactly when the parts are joined", () => {
    const text = Array.from({ length: 12 }, (_, i) => section(i)).join("") + "end";
    const parts = splitForRoom(text, 600);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    for (const p of parts) expect(estimateTokens(p)).toBeLessThanOrEqual(600);
  });

  it("cuts before a heading where it can", () => {
    const text = Array.from({ length: 6 }, (_, i) => section(i)).join("");
    const parts = splitForRoom(text, 600);
    for (const p of parts) expect(p.startsWith("## Part ")).toBe(true);
  });

  it("falls back to blank lines, line breaks and finally anywhere", () => {
    const paras = Array.from({ length: 10 }, () => "word ".repeat(100)).join("\n\n");
    const byPara = splitForRoom(paras, 400);
    expect(byPara.join("")).toBe(paras);
    for (const p of byPara.slice(0, -1)) expect(p.endsWith("\n")).toBe(true);
    const solid = "가".repeat(1000);
    const bySize = splitForRoom(solid, 300);
    expect(bySize.join("")).toBe(solid);
    expect(bySize).toHaveLength(3);
    expect(splitForRoom("", 100)).toEqual([]);
  });
});

describe("request timeouts", () => {
  it("turns the provider's minutes into milliseconds, or nothing", () => {
    expect(requestTimeouts({})).toBeUndefined();
    expect(requestTimeouts({ startTimeout: 10 })).toEqual({ firstByteMs: 600_000 });
    expect(requestTimeouts({ idleTimeout: 1 })).toEqual({ idleMs: 60_000 });
  });
});
