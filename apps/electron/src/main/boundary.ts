// The boundary between the IPC layer and the storage sidecar and vault code. The shell ships a stub that
// reports "unavailable"; the sidecar lifecycle replaces it without touching the IPC or preload code.
import type { BackendRequest, BackendSession, VaultRef } from "../shared/desktop-api";

export interface BackendBoundary {
  /** Opens (or re-opens) a window's connection. */
  open(windowId: number): Promise<BackendSession>;
  /** Forwards an already shape-validated request; frames come back through `emitFrame`. */
  request(windowId: number, req: BackendRequest): void;
  close(windowId: number): Promise<void>;
  vault: {
    current(): Promise<VaultRef | null>;
    recent(): Promise<VaultRef[]>;
    choose(windowId: number): Promise<VaultRef | null>;
    openDefault(): Promise<VaultRef>;
    open(vaultId: string): Promise<VaultRef>;
    forget(vaultId: string): Promise<void>;
    reveal(noteId: string | undefined): Promise<void>;
  };
}

const unavailable = (): Promise<never> => Promise.reject(new Error("backend-unavailable"));

export function createStubBoundary(
  emitFrame: (windowId: number, frame: unknown) => void,
): BackendBoundary {
  return {
    open: unavailable,
    request: (windowId, req) => {
      // Answer with an error frame so the caller's in-flight request settles.
      emitFrame(windowId, { t: "res", id: req.id, ok: false, error: { code: "unavailable" } });
    },
    close: () => Promise.resolve(),
    vault: {
      current: () => Promise.resolve(null),
      recent: () => Promise.resolve([]),
      choose: unavailable,
      openDefault: unavailable,
      open: unavailable,
      forget: unavailable,
      reveal: unavailable,
    },
  };
}
