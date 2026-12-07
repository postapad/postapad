// The durable link between a `Conflict:` copy and the note it was copied from. The sync engine records each pair in the
// sync state; the git backup controller publishes them here, and resolving a conflict clears its pair.
let pairs: Readonly<Record<string, string>> = {};
let clearer: ((copyId: string) => Promise<void>) | null = null;

/** Copy note id (upper case) to original note id. */
export const getConflictPairs = (): Readonly<Record<string, string>> => pairs;

export function setConflictPairs(next: Readonly<Record<string, string>> | undefined): void {
  pairs = Object.fromEntries(
    Object.entries(next ?? {}).map(([c, o]) => [c.toUpperCase(), o.toUpperCase()]),
  );
}

/** The backup controller registers how a pair is removed from the stored state. */
export function setConflictPairClearer(fn: ((copyId: string) => Promise<void>) | null): void {
  clearer = fn;
}

/** Resolving removes the pair; a failure to store it only leaves a stale pair that the note lists ignore. */
export async function clearConflictPair(copyId: string): Promise<void> {
  const id = copyId.toUpperCase();
  pairs = Object.fromEntries(Object.entries(pairs).filter(([k]) => k !== id));
  try {
    await clearer?.(id);
  } catch {
    // the pair of a note that is no longer a conflict is never shown
  }
}
