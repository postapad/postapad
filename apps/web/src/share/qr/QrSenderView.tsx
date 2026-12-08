import { useEffect, useRef, useState } from "preact/hooks";
import {
  QR_DEFAULT_BLOCK_SIZE,
  QR_DENSE_BLOCK_SIZE,
  QrSender,
  packPayload,
  platformCompression,
} from "@postapad/core/share/qr";
import { t, useLang } from "../../i18n";
import { drawQr } from "./render";
import { newTransferId } from "./transfer-id";
import "./qr.css";

export interface QrSenderViewProps {
  /** The bytes to send (a share bundle, plain or already age-encrypted). */
  data: Uint8Array;
  /** True when `data` is age-encrypted (sets the frame flag; this view does not encrypt). */
  age?: boolean;
  /** Starting speed in frames per second. */
  fps?: number;
  onClose?(): void;
  /** Called whenever a sender is (re)built, so tests can read frame texts. */
  onSender?(sender: QrSender): void;
}

const MIN_FPS = 1;
const MAX_FPS = 12;
const DEFAULT_FPS = 6;

/** Shows the data as an endless animation of QR frames for another device's camera. */
export function QrSenderView(props: QrSenderViewProps) {
  useLang();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [fps, setFps] = useState(() =>
    Math.min(MAX_FPS, Math.max(MIN_FPS, props.fps ?? DEFAULT_FPS)),
  );
  const [dense, setDense] = useState(false);
  const [paused, setPaused] = useState(false);
  // Read by the frame timer, so no frame advances after Pause even before the timer is cleared on the next render.
  const pausedRef = useRef(false);
  const [sender, setSender] = useState<QrSender | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);
  const seqRef = useRef(0);
  const transferId = useRef<Uint8Array>(newTransferId());

  // Pack and build the sender again when the data or the frame size changes (a new frame size is a new transfer).
  useEffect(() => {
    const life = { alive: true };
    setSender(null);
    setError(null);
    void (async () => {
      try {
        const { payload, flags } = await packPayload(props.data, {
          compression: platformCompression(),
          age: props.age,
        });
        if (!life.alive) return;
        transferId.current = newTransferId();
        const s = new QrSender(payload, {
          transferId: transferId.current,
          flags,
          blockSize: dense ? QR_DENSE_BLOCK_SIZE : QR_DEFAULT_BLOCK_SIZE,
        });
        seqRef.current = 0;
        setSeq(0);
        setSender(s);
        props.onSender?.(s);
      } catch {
        if (life.alive)
          setError(
            t(
              "qr.send.tooLarge",
              "This is too large for QR codes. Send it as a file or with a paired device instead.",
            ),
          );
      }
    })();
    return () => {
      life.alive = false;
    };
  }, [props.data, props.age, dense]);

  // Draw the current frame whenever the sequence number moves.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!sender || !canvas) return;
    drawQr(canvas, sender.text(seq));
  }, [sender, seq]);

  // Advance the frame at the chosen speed. The timer only paces the display; the receiver accepts any order.
  useEffect(() => {
    if (!sender || paused) return;
    const id = window.setInterval(
      () => {
        if (pausedRef.current) return;
        seqRef.current += 1;
        setSeq(seqRef.current);
      },
      Math.round(1000 / fps),
    );
    return () => window.clearInterval(id);
  }, [sender, paused, fps]);

  const k = sender?.k ?? 0;
  const round = k > 0 ? Math.floor(seq / k) + 1 : 1;

  return (
    <div class="qr-view" data-testid="qr-sender">
      {error ? (
        <p class="qr-error" role="alert" data-testid="qr-send-error">
          {error}
        </p>
      ) : (
        <>
          <canvas
            ref={canvasRef}
            class="qr-canvas"
            data-testid="qr-canvas"
            role="img"
            aria-label={t("qr.send.canvasLabel", "Animated QR code")}
          />
          <progress
            class="qr-progress"
            data-testid="qr-send-progress"
            max={k || 1}
            value={k ? seq % k : 0}
          />
          <p class="qr-status" data-testid="qr-send-status">
            {sender
              ? t(
                  "qr.send.status",
                  "Frame {n}, round {round}. Point the other device's camera here.",
                  {
                    n: String(seq + 1),
                    round: String(round),
                  },
                )
              : t("qr.send.preparing", "Preparing…")}
          </p>
          {sender?.overSoftCap && (
            <p class="qr-status" data-testid="qr-send-slow">
              {t("qr.send.slow", "This is large and can take a few minutes to scan.")}
            </p>
          )}
          <div class="qr-controls">
            <label>
              {t("qr.send.speed", "Speed")}
              <input
                type="range"
                min={MIN_FPS}
                max={MAX_FPS}
                value={fps}
                data-testid="qr-fps"
                onInput={(e) => setFps(Number(e.currentTarget.value))}
              />
              <span data-testid="qr-fps-value">
                {t("qr.send.fps", "{n} frames/s", { n: String(fps) })}
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={dense}
                data-testid="qr-dense"
                onChange={(e) => setDense(e.currentTarget.checked)}
              />
              {t("qr.send.dense", "Denser codes (needs a steady camera)")}
            </label>
            <button
              type="button"
              class="btn"
              data-testid="qr-pause"
              onClick={() => {
                pausedRef.current = !pausedRef.current;
                setPaused(pausedRef.current);
              }}
            >
              {paused ? t("qr.send.resume", "Resume") : t("qr.send.pause", "Pause")}
            </button>
            {props.onClose && (
              <button
                type="button"
                class="btn"
                data-testid="qr-send-close"
                onClick={() => props.onClose?.()}
              >
                {t("qr.close", "Close")}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
