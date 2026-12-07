import { describe, expect, it } from "vitest";
import { createThinkSplitter, splitThink } from "./think";

describe("think splitter", () => {
  it("splits a whole reply", () => {
    expect(splitThink(["<think>plan it</think>\n\nAnswer"])).toEqual([
      { type: "thinking", text: "plan it" },
      { type: "text", text: "Answer" },
    ]);
  });
  it("passes plain text through", () => {
    expect(splitThink(["a < b ", "and <c> d"])).toEqual([
      { type: "text", text: "a < b and <c> d" },
    ]);
  });
  it("handles tags cut at every chunk border", () => {
    const text = "Hi <think>hmm</think> done";
    const whole = splitThink([text]);
    expect(whole).toEqual([
      { type: "text", text: "Hi " },
      { type: "thinking", text: "hmm" },
      { type: "text", text: "done" },
    ]);
    for (let i = 1; i < text.length; i++)
      expect(splitThink([text.slice(0, i), text.slice(i)])).toEqual(whole);
    expect(splitThink(text.split(""))).toEqual(whole);
  });
  it("never emits half a tag early, and releases it on flush", () => {
    const s = createThinkSplitter();
    expect(s.push("x <thi")).toEqual([{ type: "text", text: "x " }]);
    expect(s.flush()).toEqual([{ type: "text", text: "<thi" }]);
  });
  it("keeps an unclosed think block as thinking", () => {
    expect(splitThink(["<think>still going"])).toEqual([{ type: "thinking", text: "still going" }]);
  });
  it("supports several blocks", () => {
    expect(splitThink(["<think>a</think>x<think>b</think>y"])).toEqual([
      { type: "thinking", text: "a" },
      { type: "text", text: "x" },
      { type: "thinking", text: "b" },
      { type: "text", text: "y" },
    ]);
  });
});
