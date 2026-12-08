// Decodes QR symbols from camera frames off the main thread: the browser's BarcodeDetector when it exists
// (Chrome on Android, macOS, ChromeOS), else zxing-wasm. The wasm file is served from our own origin (no request
// leaves the device by default: the library's CDN address is replaced) and the library is loaded only when needed.
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";

export interface ScanIn {
  type: "frame";
  image: ImageData;
}
export type ScanOut =
  | { type: "ready"; engine: "native" | "zxing" }
  | { type: "texts"; texts: string[] }
  | { type: "error"; message: string };

interface DetectorLike {
  detect(image: ImageData): Promise<{ rawValue: string }[]>;
}
interface DetectorCtor {
  new (opts: { formats: string[] }): DetectorLike;
  getSupportedFormats?(): Promise<string[]>;
}

const scope = self as unknown as {
  BarcodeDetector?: DetectorCtor;
  postMessage(m: ScanOut): void;
  onmessage: ((e: MessageEvent<ScanIn>) => void) | null;
};

let detect: ((image: ImageData) => Promise<string[]>) | null = null;

async function init(): Promise<void> {
  const BD = scope.BarcodeDetector;
  if (BD) {
    try {
      const formats = (await BD.getSupportedFormats?.()) ?? ["qr_code"];
      if (formats.includes("qr_code")) {
        const d = new BD({ formats: ["qr_code"] });
        detect = async (image) => (await d.detect(image)).map((b) => b.rawValue);
        scope.postMessage({ type: "ready", engine: "native" });
        return;
      }
    } catch {
      /* fall through to zxing-wasm */
    }
  }
  const z = await import("zxing-wasm/reader");
  await z.prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith(".wasm") ? wasmUrl : prefix + path,
    },
    fireImmediately: true,
  });
  detect = async (image) => {
    const found = await z.readBarcodes(image, {
      formats: ["QRCode"],
      maxNumberOfSymbols: 1,
      tryHarder: true,
    });
    return found.filter((r) => r.isValid).map((r) => r.text);
  };
  scope.postMessage({ type: "ready", engine: "zxing" });
}

const ready = init().catch((err: unknown) => {
  scope.postMessage({ type: "error", message: err instanceof Error ? err.message : String(err) });
});

scope.onmessage = (e) => {
  void (async () => {
    await ready;
    let texts: string[] = [];
    try {
      if (detect) texts = await detect(e.data.image);
    } catch {
      texts = []; // a frame that cannot be read is skipped
    }
    scope.postMessage({ type: "texts", texts });
  })();
};
