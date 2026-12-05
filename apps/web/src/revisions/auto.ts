// Automatic ("idle") revision snapshots: a tracked note that this tab saved gets a snapshot once nobody has
// changed it for the idle time (5 minutes). A snapshot copies the stored text, never the
// editor's, and never runs while an IME composition is in progress: the timer is retried shortly instead. When the
// page is hidden the due snapshots are taken at once (same composition rule). DOM-free: storage events, timers and
// the editor state are injected.
import type { StorageListener } from "@postapad/core";

export const DEFAULT_IDLE_MS = 5 * 60_000;
export const COMPOSING_RETRY_MS = 500;

export interface AutoSnapshotDeps {
  /** Storage change events (only this tab's own note updates arm a timer). */
  watch(listener: StorageListener): () => void;
  /** The note keeps a revision history (vault-wide or per-note setting). */
  tracked(noteId: string): boolean;
  /** Snapshots may be written now (capability present, this tab may write, not paused). */
  enabled(): boolean;
  /** An IME composition is in progress in the editor. */
  composing(): boolean;
  /** Takes the snapshot (errors are handled by the caller's implementation). */
  snapshot(noteId: string): Promise<void>;
  idleMs?(): number;
  retryMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class AutoSnapshots {
  private readonly timers = new Map<string, unknown>();
  private readonly running = new Set<string>();
  private readonly off: () => void;
  private readonly set: (fn: () => void, ms: number) => unknown;
  private readonly clear: (handle: unknown) => void;
  private disposed = false;

  constructor(private readonly deps: AutoSnapshotDeps) {
    this.set = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clear = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.off = deps.watch((event) => {
      if (event.kind !== "note" || event.origin !== "local") return;
      if (event.change === "updated") {
        if (this.deps.tracked(event.id)) this.arm(event.id, this.idle());
      } else if (event.change === "trashed" || event.change === "purged") this.cancel(event.id);
    });
  }

  /** Notes with a snapshot waiting for the idle time. */
  pending(): string[] {
    return [...this.timers.keys()];
  }

  /** Drops the timers of notes that are no longer tracked (settings changed). */
  retrack(): void {
    for (const id of [...this.timers.keys()]) if (!this.deps.tracked(id)) this.cancel(id);
  }

  /** Takes every waiting snapshot now (page hidden). Skipped while composing: the timers stay. */
  async flushDue(): Promise<void> {
    if (this.deps.composing()) return;
    await Promise.all(this.pending().map((id) => this.fire(id)));
  }

  dispose(): void {
    this.disposed = true;
    this.off();
    for (const id of [...this.timers.keys()]) this.cancel(id);
  }

  private idle(): number {
    return this.deps.idleMs?.() ?? DEFAULT_IDLE_MS;
  }

  private arm(id: string, ms: number): void {
    if (this.disposed) return;
    this.cancel(id);
    this.timers.set(
      id,
      this.set(() => void this.fire(id), ms),
    );
  }

  private cancel(id: string): void {
    const h = this.timers.get(id);
    if (h !== undefined) this.clear(h);
    this.timers.delete(id);
  }

  private async fire(id: string): Promise<void> {
    this.cancel(id);
    if (this.disposed || !this.deps.enabled() || !this.deps.tracked(id)) return;
    if (this.deps.composing()) {
      this.arm(id, this.deps.retryMs ?? COMPOSING_RETRY_MS);
      return;
    }
    if (this.running.has(id)) return;
    this.running.add(id);
    try {
      await this.deps.snapshot(id);
    } finally {
      this.running.delete(id);
    }
  }
}
