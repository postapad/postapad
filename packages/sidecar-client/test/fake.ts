// A scripted transport for unit tests.
import type { NoteRecord, NoteSummary, Ulid } from "@postapad/core";
import {
  DEFAULT_LIMITS,
  SidecarBackend,
  SidecarLink,
  type ErrorDetail,
  type HelloResult,
  type HostFrame,
  type RequestFrame,
  type RpcTransport,
  type SidecarFrame,
  type SidecarLimits,
  type WireErrorCode,
} from "../src/index";

type Listener = (frame: SidecarFrame | HostFrame) => void;

export class FakeTransport implements RpcTransport {
  readonly sent: RequestFrame[] = [];
  handler: ((frame: RequestFrame) => void) | null = null;
  cancel?: (conn: number, id: number) => void;
  private readonly listeners = new Set<Listener>();

  send(frame: RequestFrame): void {
    this.sent.push(frame);
    this.handler?.(frame);
  }
  onFrame(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(frame: SidecarFrame | HostFrame): void {
    for (const l of [...this.listeners]) l(frame);
  }
  ok(frame: RequestFrame, result: unknown): void {
    this.emit({ t: "res", id: frame.id, conn: frame.conn, ok: true, result });
  }
  fail(
    frame: RequestFrame,
    code: WireErrorCode,
    extra: { detail?: ErrorDetail; currentRev?: string | null } = {},
  ): void {
    this.emit({
      t: "res",
      id: frame.id,
      conn: frame.conn,
      ok: false,
      error: { code, message: "test", ...extra },
    });
  }
  methods(): string[] {
    return this.sent.map((f) => f.method);
  }
}

export function makeHello(limits: Partial<SidecarLimits> = {}): HelloResult {
  return {
    sidecarApi: 1,
    version: "0.0.0",
    vault: { id: "01JFD3Q8ZK7W2N5V9XGMRT4B6C", name: "Test", readOnly: false },
    capabilities: {
      kind: "folder",
      persistent: true,
      folders: true,
      fileNames: true,
      blobs: true,
      externalChanges: true,
      vaultFiles: true,
      revisions: true,
      textSearch: false,
      foreignFiles: true,
    },
    limits: { ...DEFAULT_LIMITS, ...limits },
  };
}

export function setup(limits: Partial<SidecarLimits> = {}, conns = [1]) {
  const transport = new FakeTransport();
  const link = new SidecarLink(transport);
  const hello = makeHello(limits);
  const backends = conns.map((c) => new SidecarBackend(link, c, hello));
  return { transport, link, backends, backend: backends[0]! };
}

export const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C" as Ulid;

export function summary(rev: string, id: string = ID): NoteSummary {
  return { id, rev } as unknown as NoteSummary;
}
export function record(rev: string, text: string, id: string = ID): NoteRecord {
  return { id, rev, text } as unknown as NoteRecord;
}
