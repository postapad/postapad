import { clearPicked } from "./multi-select";

/** Moves notes one after the other (a failure stops the rest and rejects); the selection is dropped when done. */
export async function moveMany(
  ids: readonly string[],
  move: (id: string) => Promise<unknown>,
): Promise<void> {
  for (const id of ids) await move(id);
  clearPicked();
}
