// Node stdio transport for tests: spawns the sidecar binary and speaks NDJSON over its pipes.
// Test-only; the package's `src/` stays free of Node APIs.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  decodeSidecarFrame,
  encodeRequest,
  type ConnId,
  type HostFrame,
  type RequestFrame,
  type RequestId,
  type RpcTransport,
  type SidecarFrame,
} from "../src/index";

type Listener = (frame: SidecarFrame | HostFrame) => void;

export class NodeStdioTransport implements RpcTransport {
  readonly child: ChildProcessWithoutNullStreams;
  /** Resolves with the exit code once the process ended and all its output was delivered. */
  readonly exited: Promise<number | null>;
  /** stderr lines (log), kept for failure messages. */
  readonly stderr: string[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly inflight = new Map<RequestId, ConnId>();
  private buffer: Buffer = Buffer.alloc(0);
  private epoch = 1;

  constructor(bin: string, args: readonly string[]) {
    this.child = spawn(bin, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdin.on("error", () => undefined); // a dead child: the exit handler reports it
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr.push(chunk.toString("utf8"));
    });
    this.exited = new Promise((resolve) => {
      this.child.on("close", (code) => {
        this.drain();
        // Like the host: every request still in flight ends with "outcome unknown", then the link is down.
        for (const [id, conn] of this.inflight) {
          this.emit({
            t: "res",
            id,
            conn,
            ok: false,
            error: {
              code: "unavailable",
              detail: "outcome-unknown",
              message: "storage engine stopped",
            },
          });
        }
        this.inflight.clear();
        this.emit({ t: "link", state: "down", epoch: this.epoch });
        resolve(code);
      });
    });
  }

  send(frame: RequestFrame): void {
    this.inflight.set(frame.id, frame.conn);
    this.child.stdin.write(encodeRequest(frame));
  }

  /** Writes raw bytes to stdin (malformed-frame tests). */
  writeRaw(text: string): void {
    this.child.stdin.write(text);
  }

  closeStdin(): void {
    this.child.stdin.end();
  }

  onFrame(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private drain(): void {
    for (;;) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl < 0) return;
      const line = this.buffer.subarray(0, nl).toString("utf8");
      this.buffer = this.buffer.subarray(nl + 1);
      if (line === "") continue;
      const frame = decodeSidecarFrame(line);
      if (frame === null)
        throw new Error(`the sidecar wrote an invalid frame: ${line.slice(0, 200)}`);
      if (frame.t === "res" && frame.id !== null) this.inflight.delete(frame.id);
      this.emit(frame);
    }
  }

  private emit(frame: SidecarFrame | HostFrame): void {
    for (const l of [...this.listeners]) l(frame);
  }
}
