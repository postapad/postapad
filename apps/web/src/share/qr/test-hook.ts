// Test-only entry for the QR views (built only with VITE_E2E=1, like the other test hooks). The product mounts these
// views from the Share and Receive dialogs; this lets a browser test mount them on their own.
import { h, render } from "preact";
import type { AddResult, QrSender } from "@postapad/core/share/qr";
import { QrReceiverView } from "./QrReceiverView";
import { QrSenderView } from "./QrSenderView";

export interface PostapadQrHook {
  mountSender(data: number[], opts?: { fps?: number; age?: boolean }): void;
  unmountSender(): void;
  /** Text of frame `seq` of the mounted sender (null before it is ready). */
  senderText(seq: number): string | null;
  senderBlocks(): number;
  mountReceiver(): void;
  unmountReceiver(): void;
  /** Feeds one frame text to the mounted receiver without the camera. */
  feed(text: string): AddResult | null;
  /** The bytes delivered by the receiver, or null. */
  result(): { data: number[]; age: boolean } | null;
}

/** A layer above the app shell (which fills the viewport), so the mounted views can be seen and clicked. */
function layer(): HTMLElement {
  let el = document.getElementById("qr-test-layer");
  if (!el) {
    el = document.createElement("div");
    el.id = "qr-test-layer";
    Object.assign(el.style, {
      position: "fixed",
      top: "0",
      left: "0",
      zIndex: "2147483647",
      maxHeight: "100vh",
      overflow: "auto",
      background: "Canvas",
    });
    document.body.append(el);
  }
  return el;
}

function host(id: string): HTMLElement {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    layer().append(el);
  }
  return el;
}

export function installQrTestHook(): void {
  let sender: QrSender | null = null;
  let feedFn: ((text: string) => AddResult) | null = null;
  let result: { data: number[]; age: boolean } | null = null;
  const hook: PostapadQrHook = {
    mountSender(data, opts) {
      sender = null;
      render(
        h(QrSenderView, {
          data: new Uint8Array(data),
          fps: opts?.fps,
          age: opts?.age,
          onSender: (s) => {
            sender = s;
          },
        }),
        host("qr-test-sender"),
      );
    },
    unmountSender() {
      render(null, host("qr-test-sender"));
      sender = null;
    },
    senderText: (seq) => sender?.text(seq) ?? null,
    senderBlocks: () => sender?.k ?? 0,
    mountReceiver() {
      result = null;
      render(
        h(QrReceiverView, {
          onResult: (data, info) => {
            result = { data: Array.from(data), age: info.age };
          },
          onController: (f) => {
            feedFn = f;
          },
        }),
        host("qr-test-receiver"),
      );
    },
    unmountReceiver() {
      render(null, host("qr-test-receiver"));
      feedFn = null;
    },
    feed: (text) => feedFn?.(text) ?? null,
    result: () => result,
  };
  (globalThis as unknown as { __postapadQr: PostapadQrHook }).__postapadQr = hook;
}
