import { useEffect, useRef, useState } from "preact/hooks";
import {
  FLAG_AGE,
  QrReceiver,
  platformCompression,
  unpackPayload,
  type AddResult,
} from "@postapad/core/share/qr";
import { t, useLang } from "../../i18n";
import { startScanner, type Scanner } from "./scanner";
import "./qr.css";

export interface QrReceiverViewProps {
  /** Called once with the original bytes after the checksum matched and the data was unpacked. */
  onResult(data: Uint8Array, info: { age: boolean }): void;
  onClose?(): void;
  /** Hands the owner a function that feeds one scanned frame text (tests drive the receiver through it). */
  onController?(feed: (text: string) => AddResult): void;
}

type Phase = "starting" | "scanning" | "paused" | "done" | "denied" | "unsupported" | "failed";

/** Opens the camera, reads QR frames and shows the progress. The camera is requested only once this view opens. */
export function QrReceiverView(props: QrReceiverViewProps) {
  useLang();
  const videoRef = useRef<HTMLVideoElement>(null);
  const receiver = useRef<QrReceiver>(new QrReceiver());
  const scanner = useRef<Scanner | null>(null);
  const finished = useRef(false);
  const [phase, setPhase] = useState<Phase>("starting");
  const [known, setKnown] = useState(0);
  const [total, setTotal] = useState(0);
  const [engine, setEngine] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const finish = async (): Promise<void> => {
    const r = receiver.current;
    const payload = r.payload;
    if (!payload || finished.current) return;
    finished.current = true;
    scanner.current?.stop();
    scanner.current = null;
    try {
      const data = await unpackPayload(payload, r.flagBits, platformCompression());
      setPhase("done");
      props.onResult(data, { age: (r.flagBits & FLAG_AGE) !== 0 });
    } catch {
      setPhase("failed");
      setProblem(
        t("qr.recv.unpackFailed", "The data could not be unpacked. Try again from the start."),
      );
    }
  };

  const feed = (text: string): AddResult => {
    const r = receiver.current;
    const res = r.add(text);
    setKnown(r.blocksKnown);
    setTotal(r.blocksTotal);
    if (r.hasFailed && !finished.current) {
      setPhase("failed");
      setProblem(
        t("qr.recv.corrupt", "The scan did not match its checksum. Try again from the start."),
      );
    }
    if (res.kind === "done") void finish();
    return res;
  };

  const stop = (): void => {
    scanner.current?.stop();
    scanner.current = null;
  };

  const start = async (): Promise<void> => {
    const video = videoRef.current;
    if (!video || scanner.current || finished.current) return;
    setPhase("starting");
    try {
      scanner.current = await startScanner({
        video,
        onText: (text) => {
          feed(text);
        },
        onEngine: setEngine,
        onError: () => {
          setProblem(t("qr.recv.scanFailed", "The scanner could not start."));
          setPhase("failed");
        },
      });
      setPhase("scanning");
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      setPhase(
        name === "NotAllowedError" || name === "SecurityError"
          ? "denied"
          : name === "NotFoundError" ||
              (err instanceof Error && err.message === "camera-unsupported")
            ? "unsupported"
            : "failed",
      );
    }
  };

  useEffect(() => {
    props.onController?.(feed);
    void start();
    // Release the camera when the page is hidden or closed; the user resumes with a button.
    const onHide = (): void => {
      if (document.visibilityState === "hidden" && scanner.current) {
        stop();
        setPhase("paused");
      }
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, []);

  const restart = (): void => {
    receiver.current = new QrReceiver();
    finished.current = false;
    setKnown(0);
    setTotal(0);
    setProblem(null);
    void start();
  };

  const message: Record<Phase, string> = {
    starting: t("qr.recv.starting", "Starting the camera…"),
    scanning: t("qr.recv.scanning", "Point the camera at the animated QR code."),
    paused: t("qr.recv.paused", "The camera was paused because the page was hidden."),
    done: t("qr.recv.done", "Received."),
    denied: t(
      "qr.recv.denied",
      "Camera access was not allowed. Allow it in the browser's site settings and try again.",
    ),
    unsupported: t("qr.recv.unsupported", "This device has no camera that the page can use."),
    failed: problem ?? t("qr.recv.failed", "The camera could not be started."),
  };

  return (
    <div class="qr-view" data-testid="qr-receiver" data-phase={phase} data-engine={engine}>
      <video ref={videoRef} class="qr-video" data-testid="qr-video" playsInline muted />
      <progress
        class="qr-progress"
        data-testid="qr-recv-progress"
        max={total || 1}
        value={total ? known : 0}
      />
      <p
        class={phase === "denied" || phase === "failed" ? "qr-error" : "qr-status"}
        role="status"
        data-testid="qr-recv-status"
      >
        {message[phase]}
      </p>
      {total > 0 && phase !== "done" && (
        <p class="qr-status" data-testid="qr-recv-count">
          {t("qr.recv.count", "{known} of {total} parts", {
            known: String(known),
            total: String(total),
          })}
        </p>
      )}
      <div class="qr-controls">
        {(phase === "paused" || phase === "denied" || phase === "failed") && (
          <button type="button" class="btn" data-testid="qr-recv-retry" onClick={restart}>
            {t("qr.recv.retry", "Try again")}
          </button>
        )}
        {props.onClose && (
          <button
            type="button"
            class="btn"
            data-testid="qr-recv-close"
            onClick={() => props.onClose?.()}
          >
            {t("qr.close", "Close")}
          </button>
        )}
      </div>
    </div>
  );
}
