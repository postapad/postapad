// Source checks for the AI protocol adapters: no model id literal in non-test code, and no network, timer,
// decoder or platform API (the lint rules cover core imports; this also catches calls through property access).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../src/ai/adapters");
const FILES = ["sse", "think", "run", "fake-transport", "anthropic", "openai-compatible", "index"];
const MODEL_ID =
  /claude-(opus|sonnet|haiku|fable|mythos|\d)|gpt-\d|\bo[134]-|llama-?\d|gemini|mistral-|qwen\d|deepseek-/i;
const FORBIDDEN = /\b(fetch|setTimeout|setInterval|TextDecoder|XMLHttpRequest|WebSocket)\b/;

const code = (f: string): string =>
  readFileSync(join(DIR, `${f}.ts`), "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

describe("ai adapters source", () => {
  it("contains no model id literal", () => {
    for (const f of FILES) expect(MODEL_ID.test(code(f)), f).toBe(false);
  });
  it("uses no network, timer or decoder API", () => {
    for (const f of FILES) expect(FORBIDDEN.test(code(f)), f).toBe(false);
  });
});
