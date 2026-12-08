import { expect, test } from "./fixtures";

// The test build exposes window.__postapadQr to mount the QR views on their own (the dialogs are in share-local.spec.ts).
interface QrHook {
  mountSender(data: number[], opts?: { fps?: number }): void;
  unmountSender(): void;
  senderText(seq: number): string | null;
  senderBlocks(): number;
  mountReceiver(): void;
  unmountReceiver(): void;
  feed(text: string): { kind: string } | null;
  result(): { data: number[]; age: boolean } | null;
}
declare global {
  interface Window {
    __postapadQr: QrHook;
    __camCalls: number;
    __useSenderStream: boolean;
  }
}

const sample = (n: number): number[] => Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);
/** Bytes that do not compress (the sender deflates its payload, which turns `sample` into a single frame). */
const noise = (n: number): number[] => {
  let x = 0x2545f491;
  return Array.from({ length: n }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 255;
  });
};

test.beforeEach(async ({ page }) => {
  // Count camera requests; the stream (when asked for) is the sender's own canvas, so the whole
  // video -> worker -> decoder path runs.
  await page.addInitScript(() => {
    window.__camCalls = 0;
    window.__useSenderStream = false;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          window.__camCalls++;
          if (!window.__useSenderStream) throw new DOMException("no camera", "NotFoundError");
          const c = document.querySelector<HTMLCanvasElement>('[data-testid="qr-canvas"]');
          if (!c) throw new DOMException("no source", "NotFoundError");
          return c.captureStream(30);
        },
      },
    });
  });
  await page.goto("/");
  await page.waitForFunction(() => !!window.__postapadQr);
});

test("the sender animates frames, shows progress and honours speed and pause", async ({ page }) => {
  await page.evaluate((d) => window.__postapadQr.mountSender(d, { fps: 12 }), sample(4000));
  const canvas = page.getByTestId("qr-canvas");
  await expect(canvas).toBeVisible();
  await expect(page.getByTestId("qr-send-status")).toContainText("Frame");
  const first = await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL());
  await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL())).not.toBe(first);

  await page.getByTestId("qr-pause").click();
  const frozen = await page.getByTestId("qr-send-status").textContent();
  await page.waitForTimeout(500);
  await expect(page.getByTestId("qr-send-status")).toHaveText(frozen!);
  await page.getByTestId("qr-pause").click();

  await page.getByTestId("qr-fps").fill("3");
  await expect(page.getByTestId("qr-fps-value")).toContainText("3");
  expect(await page.evaluate(() => window.__camCalls)).toBe(0); // a sender never asks for the camera
});

test("the receiver rebuilds the data from frame texts fed in without the camera", async ({
  page,
}) => {
  const data = sample(3000);
  await page.evaluate((d) => window.__postapadQr.mountSender(d, { fps: 1 }), data);
  await page.waitForFunction(() => window.__postapadQr.senderBlocks() > 0);
  await page.evaluate(() => window.__postapadQr.mountReceiver());
  // The camera is asked for only after the receiver opens (this test has no camera, so it reports none).
  await expect.poll(() => page.evaluate(() => window.__camCalls)).toBe(1);

  const k = await page.evaluate(() => window.__postapadQr.senderBlocks());
  for (let seq = 0; seq < k; seq++) {
    await page.evaluate((s) => {
      const q = window.__postapadQr;
      q.feed(q.senderText(s)!);
    }, seq);
  }
  await expect(page.getByTestId("qr-receiver")).toHaveAttribute("data-phase", "done");
  const got = await page.evaluate(() => window.__postapadQr.result());
  expect(got?.data).toEqual(data);
});

test("a corrupted frame is ignored and progress is shown", async ({ page }) => {
  await page.evaluate((d) => window.__postapadQr.mountSender(d, { fps: 1 }), noise(3000));
  await page.waitForFunction(() => window.__postapadQr.senderBlocks() > 1);
  await page.evaluate(() => window.__postapadQr.mountReceiver());
  // The receiver takes frames once it has started (it asks for the camera at the same moment).
  await expect.poll(() => page.evaluate(() => window.__camCalls)).toBe(1);
  const res = await page.evaluate(() => window.__postapadQr.feed("NOT A FRAME"));
  expect(res?.kind).toBe("rejected");
  await page.evaluate(() => {
    const q = window.__postapadQr;
    q.feed(q.senderText(0)!);
  });
  await expect(page.getByTestId("qr-recv-count")).toContainText("1 of");
  expect(await page.evaluate(() => window.__postapadQr.result())).toBeNull();
});

test("the camera is read end to end: the receiver scans the sender's animation", async ({
  page,
  browserName,
}) => {
  // The fake camera streams the sender's canvas; some browser builds have no media streams at all (Playwright's
  // WebKit on Windows), and there the receiver rightly reports that the camera could not be started.
  test.skip(
    !(await page.evaluate(() => typeof HTMLCanvasElement.prototype.captureStream === "function")),
    "this browser build has no media streams",
  );
  // Playwright's WebKit on Linux (headless WPE, no GL video sink) has captureStream, but a <video> playing a canvas
  // stream often never starts: play() stays pending at readyState 0, also on about:blank without any app code, so
  // the receiver waits in "starting". Chromium runs this case on every OS.
  test.skip(
    browserName === "webkit" && process.platform === "linux",
    "Playwright's WebKit on Linux does not reliably play a canvas stream in a video element",
  );
  const data = sample(2500);
  await page.evaluate(() => (window.__useSenderStream = true));
  await page.evaluate((d) => window.__postapadQr.mountSender(d, { fps: 4 }), data);
  await page.waitForFunction(() => window.__postapadQr.senderBlocks() > 0);
  await page.evaluate(() => window.__postapadQr.mountReceiver());
  await expect(page.getByTestId("qr-receiver")).toHaveAttribute("data-phase", "done", {
    timeout: 90_000,
  });
  const got = await page.evaluate(() => window.__postapadQr.result());
  expect(got?.data).toEqual(data);
  // The decoder is the browser's detector or the self-hosted zxing-wasm; either way no request leaves the origin.
});

test("a refused camera shows how to fix it and offers a retry", async ({ page }) => {
  await page.evaluate(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          throw new DOMException("denied", "NotAllowedError");
        },
      },
    });
    window.__postapadQr.mountReceiver();
  });
  await expect(page.getByTestId("qr-receiver")).toHaveAttribute("data-phase", "denied");
  await expect(page.getByTestId("qr-recv-retry")).toBeVisible();
});
