import { describe, expect, it, vi } from "vitest";
import { createAutoTitles, type AutoTitleDeps } from "./auto";
import { memoryAsked } from "./asked";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";
const LONG =
  "Yesterday we talked about the budget for next year and agreed to hire two more people.";

function setup(over: Partial<AutoTitleDeps> = {}) {
  let open: string | null = A;
  const revs: Record<string, string> = { [A]: "r1", [B]: "r1" };
  const texts: Record<string, string> = { [A]: LONG, [B]: "short" };
  const edited = new Set<string>();
  const subs = new Set<() => void>();
  const request = vi.fn(() => Promise.resolve("job"));
  const deps: AutoTitleDeps = {
    enabled: () => true,
    openId: () => open,
    subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)),
    rev: (id) => revs[id.toUpperCase()] ?? null,
    edited: (id) => edited.has(id.toUpperCase()),
    clearEdited: (id) => void edited.delete(id.toUpperCase()),
    flush: () => Promise.resolve(),
    composing: () => false,
    text: (id) => Promise.resolve(texts[id.toUpperCase()] ?? null),
    hasTarget: () => true,
    busy: () => false,
    request,
    asked: memoryAsked(),
    ...over,
  };
  const stop = createAutoTitles(deps);
  const go = async (id: string | null): Promise<void> => {
    open = id;
    subs.forEach((f) => f());
    await new Promise((r) => setTimeout(r, 0));
  };
  return { revs, texts, edited, request, go, stop, deps };
}

describe("automatic titles", () => {
  it("asks once after an edited untitled note is left", async () => {
    const s = setup();
    s.revs[A] = "r2";
    s.edited.add(A);
    await s.go(B);
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.request).toHaveBeenCalledWith(A);
  });
  it("does nothing while the note is only open (no timer, no typing trigger)", async () => {
    const s = setup();
    s.revs[A] = "r2";
    s.edited.add(A);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.request).not.toHaveBeenCalled();
  });
  it("does nothing when the rev changed without an edit here (a pull or another window)", async () => {
    const s = setup();
    s.revs[A] = "r2";
    await s.go(B);
    expect(s.request).not.toHaveBeenCalled();
  });
  it("does nothing for a note that was only looked at", async () => {
    const s = setup();
    await s.go(B);
    expect(s.request).not.toHaveBeenCalled();
  });
  it("does nothing while the setting is off or no provider is chosen", async () => {
    const off = setup({ enabled: () => false });
    off.revs[A] = "r2";
    off.edited.add(A);
    await off.go(B);
    expect(off.request).not.toHaveBeenCalled();
    const none = setup({ hasTarget: () => false });
    none.revs[A] = "r2";
    none.edited.add(A);
    await none.go(B);
    expect(none.request).not.toHaveBeenCalled();
  });
  it("never acts during an IME composition", async () => {
    const s = setup({ composing: () => true });
    s.revs[A] = "r2";
    s.edited.add(A);
    await s.go(B);
    expect(s.request).not.toHaveBeenCalled();
  });
  it("skips a note that has a title or too little content", async () => {
    const s = setup();
    s.revs[A] = "r2";
    s.edited.add(A);
    s.texts[A] = `# Budget\n${LONG}`;
    await s.go(B);
    expect(s.request).not.toHaveBeenCalled();
    s.revs[B] = "r2";
    s.edited.add(B);
    await s.go(A);
    expect(s.request).not.toHaveBeenCalled(); // B has only "short"
  });
  it("does not ask again after a dismissal unless the content changed a lot", async () => {
    const s = setup();
    s.revs[A] = "r2";
    s.edited.add(A);
    await s.go(B);
    expect(s.request).toHaveBeenCalledTimes(1);
    await s.go(A);
    s.revs[A] = "r3";
    s.edited.add(A);
    s.texts[A] = LONG + " Also a small addition.";
    await s.go(B);
    expect(s.request).toHaveBeenCalledTimes(1);
    await s.go(A);
    s.revs[A] = "r4";
    s.edited.add(A);
    s.texts[A] = LONG + " " + "More and more words to say about it. ".repeat(12);
    await s.go(B);
    expect(s.request).toHaveBeenCalledTimes(2);
  });
  it("does not ask while a title job for the note is waiting", async () => {
    const s = setup({ busy: () => true });
    s.revs[A] = "r2";
    s.edited.add(A);
    await s.go(B);
    expect(s.request).not.toHaveBeenCalled();
  });
  it("stops listening when stopped", async () => {
    const s = setup();
    s.stop();
    s.revs[A] = "r2";
    s.edited.add(A);
    await s.go(B);
    expect(s.request).not.toHaveBeenCalled();
  });
});
