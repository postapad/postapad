import { describe, expect, it } from "vitest";
import { boardView, resetZoom, setZoom, stepZoom } from "../src/board/store";

describe("board zoom", () => {
  it("clamps a free zoom to the allowed range", () => {
    setZoom(10);
    expect(boardView().zoom).toBe(2);
    setZoom(0.01);
    expect(boardView().zoom).toBe(0.5);
    resetZoom();
    expect(boardView().zoom).toBe(1);
  });
  it("steps to the next listed size from a free zoom", () => {
    setZoom(1.1);
    stepZoom(1);
    expect(boardView().zoom).toBe(1.25);
    setZoom(1.1);
    stepZoom(-1);
    expect(boardView().zoom).toBe(1);
    resetZoom();
  });
});
