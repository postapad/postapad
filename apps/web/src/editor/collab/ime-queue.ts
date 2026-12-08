// Incoming live-session work held back during an IME composition (docs/SYNC.md section 11). DOM-free.
//
// While the user composes (Korean, Japanese, Chinese, dead keys), nothing received from the session may touch the
// editor: a remote change would rewrite the text around the composing range and the browser would drop or double
// a syllable. So every incoming frame (sync and awareness) goes through this queue: it runs at once when no
// composition is active, and otherwise waits, in arrival order, until the composition has ended and the editor has
// read the committed text. Order is a plain FIFO; no timer decides anything.

/** An item that throws (a damaged frame) must not keep the items behind it waiting: report it and go on. */
function runItem(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    console.error("a held live-session item failed", e);
  }
}

export class ImeQueue {
  private readonly items: (() => void)[] = [];
  private draining = false;

  /** `composing` tells whether a composition is active now. */
  constructor(private readonly composing: () => boolean) {}

  /** Number of waiting items. */
  get size(): number {
    return this.items.length;
  }

  /**
   * Run `fn` now, or after everything already waiting when a composition is active (or earlier items still wait),
   * so items always run in the order they arrived.
   */
  run(fn: () => void): void {
    if (this.items.length === 0 && !this.draining && !this.composing()) {
      runItem(fn);
      return;
    }
    this.items.push(fn);
    this.drain();
  }

  /** Run the waiting items in order while no composition is active. Safe to call at any time. */
  drain(): void {
    if (this.draining) return; // an item that queues more work: the loop below picks it up
    this.draining = true;
    try {
      while (this.items.length > 0 && !this.composing()) runItem(this.items.shift()!);
    } finally {
      this.draining = false;
    }
  }

  /** Run every waiting item now, composition or not (the session ends). */
  flushAll(): void {
    this.draining = true;
    try {
      while (this.items.length > 0) runItem(this.items.shift()!);
    } finally {
      this.draining = false;
    }
  }

  /** Drop every waiting item. */
  clear(): void {
    this.items.length = 0;
  }
}
