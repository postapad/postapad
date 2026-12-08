// Author colour slots (docs/SYNC.md section 10.4). DOM-free and free of the CRDT library, so the history dialog
// can use the same mapping as live presence. The colours themselves are the --author-<n> tokens in
// styles/tokens-author.css; this file only picks the slot.

/** Number of author colours. Must equal the number of --author-<n> slots in styles/tokens-author.css (tested). */
export const AUTHOR_COUNT = 8;

/** The awareness `user.color` value of a slot: a name, never CSS (a peer cannot inject a style). */
export function authorColorId(slot: number): string {
  return `author-${slot}`;
}

/** The slot (1..AUTHOR_COUNT) named by an awareness `user.color` value, or null when it is not one. */
export function parseAuthorColor(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = /^author-([1-9]\d?)$/.exec(value);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= AUTHOR_COUNT ? n : null;
}

/** 32-bit FNV-1a of the UTF-16 code units. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The slot a device gets by default: hash of its id, the same on every device and in the history dialog. */
export function authorSlot(deviceId: string): number {
  return (fnv1a(deviceId) % AUTHOR_COUNT) + 1;
}

/**
 * The slot for a device that joins a session where `taken` slots are in use: its default slot, or the next free
 * one after it. When every slot is taken the default is kept (more people than colours share one).
 */
export function freeAuthorSlot(deviceId: string, taken: ReadonlySet<number>): number {
  const first = authorSlot(deviceId);
  for (let i = 0; i < AUTHOR_COUNT; i++) {
    const slot = ((first - 1 + i) % AUTHOR_COUNT) + 1;
    if (!taken.has(slot)) return slot;
  }
  return first;
}

/** CSS class that defines --a, --a-fg and --a-soft for a slot (styles/tokens-author.css). */
export function authorClass(slot: number): string {
  return `author-${slot}`;
}
