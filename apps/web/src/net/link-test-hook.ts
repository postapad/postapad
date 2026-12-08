// Browser-test builds only (VITE_E2E=1, imported behind that flag by main.tsx): runs the real L0 links of this page
// against a relay the test provides, so two pages can exchange frames over a WebRTC data channel and over the relay
// forwarder. It stands in for the pairing and session layers: the negotiation messages travel as plain relay signals
// here, where the app sends them inside encrypted session frames.
import {
  LINK_FRAME_MAX,
  decodeBase64,
  encodeBase64,
  type Link,
  type PeerId,
  type RoomId,
} from "@postapad/protocol";
import { createRelayClient } from "./relay/socket";
import { openForwardLink } from "./forward-link";
import { openRtcLink, type RtcSignaling } from "./rtc";

export interface LinkTestOptions {
  relayUrl: string;
  room: string;
  /** `a` starts the negotiation and the exchange; `b` echoes. */
  role: "a" | "b";
  /** `direct`: WebRTC data channel; `forward`: relay forwarder only. */
  mode: "direct" | "forward";
}

export interface LinkTestResult {
  kind: string;
  forwardAdvertised: boolean;
  iceServers: number;
  /** Sizes of the frames this side received (a: the echoes; b: the originals), first of each size. */
  sizes: number[];
  /** Sending 16385 bytes threw. */
  oversizeRejected: boolean;
  closed: boolean;
}

const SIZES = [1, 1200, LINK_FRAME_MAX];

function frame(size: number): Uint8Array {
  const f = new Uint8Array(size);
  for (let i = 0; i < size; i++) f[i] = (i * 31 + size) & 0xff;
  return f;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function run(o: LinkTestOptions): Promise<LinkTestResult> {
  const room: RoomId = o.room;
  const client = createRelayClient({ url: o.relayUrl, clientName: "postapad-e2e" });
  const welcomed = new Promise<void>((resolve) => {
    const off = client.on((e) => {
      if (e.type === "welcome") {
        off();
        resolve();
      }
    });
  });
  client.start();
  await welcomed;
  const welcome = client.welcome!;
  const joined = await client.join(room);
  const peer: PeerId =
    joined.peers[0] ??
    (await new Promise<PeerId>((resolve) => {
      const off = client.on((e) => {
        if (e.type === "peer" && e.peer.state === "joined") {
          off();
          resolve(e.peer.peer);
        }
      });
    }));

  const signaling: RtcSignaling = {
    send: (m) => void client.signal(room, encodeBase64(m), peer).catch(() => undefined),
    onMessage(l) {
      return client.on((e) => {
        if (e.type !== "signal" || e.from !== peer) return;
        const bytes = decodeBase64(e.body);
        if (bytes) l(bytes);
      });
    },
  };

  const link: Link =
    o.mode === "direct"
      ? await openRtcLink({ iceServers: welcome.ice, initiator: o.role === "a", signaling })
      : await openForwardLink({ client, room, peer });

  let closed = false;
  link.onClose(() => (closed = true));
  const seen = new Map<number, Uint8Array>();
  const result = new Promise<void>((resolve) => {
    link.onBytes((b) => {
      if (o.role === "b") link.send(b); // echo
      const want = SIZES.includes(b.length) ? frame(b.length) : null;
      if (want && same(want, b) && !seen.has(b.length)) {
        seen.set(b.length, b);
        if (seen.size === SIZES.length) resolve();
      }
    });
  });
  if (o.role === "a") {
    // Frames may be lost on a link: send again until the echo of every size arrived.
    const timer = setInterval(() => {
      for (const s of SIZES) if (!seen.has(s)) link.send(frame(s));
    }, 100);
    await result;
    clearInterval(timer);
  } else {
    await result;
  }
  let oversizeRejected = false;
  try {
    link.send(new Uint8Array(LINK_FRAME_MAX + 1));
  } catch {
    oversizeRejected = true;
  }
  return {
    kind: link.kind,
    forwardAdvertised: welcome.forward,
    iceServers: welcome.ice.length,
    sizes: [...seen.keys()].sort((x, y) => x - y),
    oversizeRejected,
    closed,
  };
}

export function installLinkTestHook(): void {
  (globalThis as unknown as { __postapadLinkTest: { run: typeof run } }).__postapadLinkTest = {
    run,
  };
}
