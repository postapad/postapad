import { describe, expect, it } from "vitest";
import type { ShellQuestion } from "@postapad/core";
import { createPageDialogs, type Question } from "./page-dialogs";

const Q: Question = {
  type: "warning",
  message: "Use this folder?",
  detail: "C:\notes",
  buttons: ["Use", "Cancel"],
  defaultId: 1,
  cancelId: 1,
};

function rig() {
  const sent: { windowId: number; q: ShellQuestion }[] = [];
  const d = createPageDialogs((windowId, q) => sent.push({ windowId, q }));
  return { d, sent };
}

describe("page dialogs", () => {
  it("returns null for a window whose page does not listen (main shows the OS dialog)", () => {
    const { d, sent } = rig();
    expect(d.ask(1, Q)).toBeNull();
    expect(sent).toEqual([]);
  });

  it("sends the question to a listening page and resolves with its answer", async () => {
    const { d, sent } = rig();
    d.ready(1);
    const p = d.ask(1, Q);
    expect(sent).toEqual([{ windowId: 1, q: { id: 1, ...Q } }]);
    expect(d.answer(1, 1, 0)).toBe(true);
    await expect(p).resolves.toBe(0);
    // Answered once: a second answer is refused.
    expect(d.answer(1, 1, 1)).toBe(false);
  });

  it("refuses an answer from another window or outside the buttons", async () => {
    const { d } = rig();
    d.ready(1);
    d.ready(2);
    const p = d.ask(1, Q);
    expect(d.answer(2, 1, 0)).toBe(false);
    expect(d.answer(1, 1, 2)).toBe(false);
    expect(d.answer(1, 1, -1)).toBe(false);
    expect(d.answer(1, 1, 0.5)).toBe(false);
    expect(d.answer(1, 99, 0)).toBe(false);
    expect(d.answer(1, 1, 1)).toBe(true);
    await expect(p).resolves.toBe(1);
  });

  it("gives the safe answer to a question when the page goes away, and stops asking it", async () => {
    const { d } = rig();
    d.ready(1);
    d.ready(2);
    const a = d.ask(1, Q);
    const b = d.ask(2, Q);
    d.gone(1, false);
    await expect(a).resolves.toBe(Q.cancelId);
    expect(d.isReady(1)).toBe(false);
    expect(d.ask(1, Q)).toBeNull();
    // The other window's question is still open.
    expect(d.answer(2, 2, 0)).toBe(true);
    await expect(b).resolves.toBe(0);
  });

  it("sends an unanswered notice again to the next page of the window (a reload after an error)", async () => {
    const { d, sent } = rig();
    const N: Question = { ...Q, type: "error", buttons: ["OK"], defaultId: 0, cancelId: 0 };
    d.ready(1);
    const p = d.ask(1, N);
    d.gone(1, false);
    // The old page cannot answer it any more.
    expect(d.answer(1, 1, 0)).toBe(false);
    d.ready(1);
    expect(sent.map((s) => s.q.id)).toEqual([1, 1]);
    d.ready(1);
    expect(sent).toHaveLength(2);
    expect(d.answer(1, 1, 0)).toBe(true);
    await expect(p).resolves.toBe(0);
  });

  it("answers a notice with its cancelId when the window closes", async () => {
    const { d } = rig();
    const N: Question = { ...Q, type: "error", buttons: ["OK"], defaultId: 0, cancelId: 0 };
    d.ready(1);
    const p = d.ask(1, N);
    d.gone(1, false);
    d.gone(1, true);
    await expect(p).resolves.toBe(0);
  });
});
