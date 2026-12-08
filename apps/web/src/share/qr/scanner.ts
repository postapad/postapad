// Camera capture for the QR receiver. The camera permission is requested here, when the receiver is opened and
// not before. Frames are sampled to a canvas and sent to the scan worker one at a time (a busy worker drops frames).
import type { ScanIn, ScanOut } from "./scan-worker";

export interface ScannerOptions {
  video: HTMLVideoElement;
  onText(text: string): void;
  onEngine?(engine: "native" | "zxing"): void;
  onError(err: Error): void;
}

export interface Scanner {
  stop(): void;
}

const MAX_SIDE = 1280;
const SAMPLE_MS = 60;

export async function startScanner(opts: ScannerOptions): Promise<Scanner> {
  const { video } = opts;
  const media = (navigator as { mediaDevices?: MediaDevices }).mediaDevices;
  if (typeof media?.getUserMedia !== "function") throw new Error("camera-unsupported");
  const stream = await media.getUserMedia({
    video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  });
  video.srcObject = stream;
  video.muted = true;
  video.setAttribute("playsinline", "");
  await video.play();

  const worker = new Worker(new URL("./scan-worker.ts", import.meta.url), { type: "module" });
  const canvas = document.createElement("canvas");
  let busy = false;
  let stopped = false;
  let timer = 0;

  worker.onmessage = (e: MessageEvent<ScanOut>) => {
    const m = e.data;
    if (m.type === "ready") opts.onEngine?.(m.engine);
    else if (m.type === "error") opts.onError(new Error(m.message));
    else {
      busy = false;
      for (const text of m.texts) opts.onText(text);
    }
  };
  worker.onerror = () => opts.onError(new Error("scan-worker"));

  const tick = (): void => {
    if (stopped) return;
    if (!busy && video.readyState >= 2 && video.videoWidth > 0) {
      const scale = Math.min(1, MAX_SIDE / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(video, 0, 0, w, h);
        const image = ctx.getImageData(0, 0, w, h);
        busy = true;
        const msg: ScanIn = { type: "frame", image };
        worker.postMessage(msg, [image.data.buffer]);
      }
    }
    timer = window.setTimeout(tick, SAMPLE_MS);
  };
  tick();

  return {
    stop() {
      stopped = true;
      window.clearTimeout(timer);
      worker.terminate();
      for (const track of stream.getTracks()) track.stop();
      video.srcObject = null;
    },
  };
}
