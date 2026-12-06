// Random note pick: a uniform choice among the notes that can be opened by "Random note". DOM-free and pure;
// the randomness is injected so the pick can be tested.
import type { NoteEntry } from "./model";

/** Notes a random pick may return: outside the trash, not archived, and not the note that is open now. */
export function randomCandidates(
  entries: readonly NoteEntry[],
  selectedId: string | null,
): NoteEntry[] {
  return entries.filter((e) => e.trashedAt === null && !e.archived && e.id !== selectedId);
}

/** Uniform pick. `random` returns a number in [0, 1); `undefined` when there is nothing to pick. */
export function pickRandom<T>(items: readonly T[], random: () => number): T | undefined {
  if (items.length === 0) return undefined;
  const i = Math.min(items.length - 1, Math.floor(random() * items.length));
  return items[i];
}

/** A number in [0, 1) from the platform's cryptographic generator (no bias from `Math.random`). */
export function cryptoRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]! / 2 ** 32;
}
