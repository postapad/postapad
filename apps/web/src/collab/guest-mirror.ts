// What a local guest window typed and the host window has not stored yet, kept in this page's own pending-mirror entry
// (`postapad:pending:<page>:<note>`, storage/save-scheduler.ts) in the same synchronous step as the change. If the host
// goes away (closed, crashed, handing over) before its hub wrote the guest's text, the text is still in the mirror:
// the guest sends it again when it joins the next host (or hosts itself), and if the guest's page dies too, the
// normal recovery of a gone page's entries brings it back, rev-checked (never written over newer text).
//
// The entry is removed only after the host confirmed, in link order after the changes, that everything it received is
// in the file ("flush" answered after its writes), and only if nothing was typed since the question was asked. A flush
// is asked only while the replica is live (joined): before that the changes have not gone out yet. No timer.
import { encodePending, type PendingStorage } from "../storage/save-scheduler";

export interface GuestMirrorDeps {
  readonly storage: PendingStorage | null;
  /** This page's mirror key for the note. */
  readonly key: string;
  /** The guest's current text (its replica). */
  text(): string;
  /** The stored rev the text builds on, as far as this window knows. */
  base(): string | undefined;
  /** The replica is joined: its changes reach the host in order. */
  live(): boolean;
  /** Asks the host to confirm that everything sent so far is stored. False: no host, or it could not store. */
  flush(): Promise<boolean>;
  now?(): number;
}

export class GuestMirror {
  /** Bumped by every local change. */
  private changes = 0;
  private held = false;
  private asking: Promise<boolean> | null = null;
  private closed = false;
  private base: string | undefined;

  constructor(private readonly d: GuestMirrorDeps) {}

  /** The stored rev the mirrored text builds on (as recorded with it). */
  entryBase(): string | undefined {
    return this.base;
  }

  /**
   * The window leaves the note while the entry still holds text no host confirmed (a host change in between):
   * `settle` stores it now, rev-checked (or keeps it as a copy); only then is the entry removed. If `settle` fails the
   * entry stays for the start-up recovery. The page's own later edits never meet it.
   */
  async settleNow(
    settle: (text: string, base: string | undefined) => Promise<void>,
  ): Promise<boolean> {
    if (!this.held) return true;
    try {
      await settle(this.d.text(), this.base);
    } catch (e) {
      console.warn("shared windows: unconfirmed text kept for recovery", e);
      return false;
    }
    this.remove();
    return true;
  }

  /** The entry holds text the host has not confirmed. */
  holds(): boolean {
    return this.held;
  }

  /** A local change: mirrored at once, then the host is asked to confirm it. */
  changed(): void {
    if (this.closed) return;
    this.changes++;
    this.write();
    void this.confirm();
  }

  /** The replica joined (again): ask the host for what the entry still holds. */
  resume(): void {
    if (this.held && !this.closed) void this.confirm();
  }

  /**
   * Asks until the host confirmed every change (true; the entry is gone) or cannot (false; the entry stays). One
   * question at a time; a change made meanwhile asks again.
   */
  confirm(): Promise<boolean> {
    if (!this.held) return Promise.resolve(true);
    this.asking ??= this.ask().finally(() => {
      this.asking = null;
    });
    return this.asking;
  }

  /** This window stores the note itself now (it hosts) and its hub wrote everything: the entry is not needed. */
  stored(): void {
    this.remove();
  }

  /** The window leaves the note. The entry stays if it still holds text (recovery decides). */
  close(): void {
    this.closed = true;
  }

  private async ask(): Promise<boolean> {
    while (this.held) {
      if (!this.d.live()) return false; // nothing confirmed before the join: resume() asks again
      const at = this.changes;
      const ok = await this.d.flush().catch(() => false);
      if (!ok) return false;
      if (this.changes === at) {
        this.remove();
        return true;
      }
    }
    return true;
  }

  private write(): void {
    this.base = this.d.base();
    try {
      this.d.storage?.setItem(
        this.d.key,
        encodePending(this.d.text(), this.d.now?.() ?? Date.now(), this.base),
      );
      this.held = true;
    } catch (e) {
      // A full or blocked localStorage: the replica still holds the text and sends it on the next join.
      console.warn("shared windows: could not mirror unsaved text", e);
      this.held = true;
    }
  }

  private remove(): void {
    this.held = false;
    try {
      this.d.storage?.removeItem(this.d.key);
    } catch {
      // nothing to remove
    }
  }
}
