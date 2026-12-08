import { describe, expect, it } from "vitest";
import { QR_DEFAULT_BLOCK_SIZE, QR_DENSE_BLOCK_SIZE, QrSender } from "@postapad/core/share/qr";
import { drawQr } from "./render";
import { newTransferId } from "./transfer-id";

/** A canvas stand-in that records the filled squares. */
function fakeCanvas() {
  const fills: [number, number, number, number][] = [];
  const ctx = {
    fillStyle: "",
    fillRect: (x: number, y: number, w: number, h: number) => fills.push([x, y, w, h]),
  };
  const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { canvas, fills };
}

const payload = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 131 + 17) & 255;
  return out;
};

describe("drawQr", () => {
  it("draws a frame of the default block size as one symbol with a quiet zone", () => {
    const sender = new QrSender(payload(3000), {
      transferId: newTransferId(),
      blockSize: QR_DEFAULT_BLOCK_SIZE,
    });
    const { canvas, fills } = fakeCanvas();
    const modules = drawQr(canvas, sender.text(0));
    expect(modules).toBeGreaterThanOrEqual(21);
    expect(modules).toBeLessThanOrEqual(177);
    expect(canvas.width).toBe(canvas.height);
    expect(canvas.width % (modules + 8)).toBe(0);
    expect(fills.length).toBeGreaterThan(modules); // background + dark modules
    const cell = canvas.width / (modules + 8);
    for (const [x, y] of fills.slice(1)) {
      expect(x).toBeGreaterThanOrEqual(4 * cell);
      expect(y).toBeGreaterThanOrEqual(4 * cell);
    }
  });

  it("fits the dense block size and repair frames in one symbol", () => {
    const sender = new QrSender(payload(5000), {
      transferId: newTransferId(),
      blockSize: QR_DENSE_BLOCK_SIZE,
    });
    for (const seq of [0, sender.k - 1, sender.k, sender.k + 7]) {
      const { canvas } = fakeCanvas();
      expect(drawQr(canvas, sender.text(seq))).toBeLessThanOrEqual(177);
    }
  });
});

describe("newTransferId", () => {
  it("returns 6 random bytes each time", () => {
    const a = newTransferId();
    const b = newTransferId();
    expect(a).toHaveLength(6);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });
});
