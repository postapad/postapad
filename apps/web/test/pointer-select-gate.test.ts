// pointerSelectGate must not stay stuck when a release is missed.
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { pointerSelectMouseDown, type PreviewCtx } from "../src/editor/cm-extensions";

function setup() {
  const listeners = new Map<string, Set<() => void>>();
  const win = {
    addEventListener: (t: string, f: () => void) => {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t)?.add(f);
    },
    removeEventListener: (t: string, f: () => void) => void listeners.get(t)?.delete(f),
  };
  const view = {
    state: EditorState.create({ doc: "a" }),
    composing: false,
    dom: { ownerDocument: { defaultView: win }, isConnected: false },
    dispatch: () => undefined,
  } as unknown as EditorView;
  const fire = (t: string) => [...(listeners.get(t) ?? [])].forEach((f) => f());
  const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
  return { view, fire, count };
}
const down = { button: 0 } as MouseEvent;

describe("pointerSelectGate", () => {
  it("clears selecting on mouseup, pointerup and pointercancel", () => {
    for (const t of ["mouseup", "pointerup", "pointercancel"]) {
      const ctx: PreviewCtx = { composing: false };
      const { view, fire, count } = setup();
      pointerSelectMouseDown(ctx)(down, view);
      expect(ctx.selecting).toBe(true);
      fire(t);
      expect(ctx.selecting).toBe(false);
      expect(count()).toBe(0);
    }
  });
  it("re-arms on a press after a missed release", () => {
    const ctx: PreviewCtx = { composing: false };
    const { view, fire, count } = setup();
    const h = pointerSelectMouseDown(ctx);
    h(down, view);
    h(down, view); // the first release never came
    expect(count()).toBe(5);
    fire("mouseup");
    expect(ctx.selecting).toBe(false);
    expect(count()).toBe(0);
  });
});
