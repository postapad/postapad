// What the commands and the tray do. The bowl lives in the pet state; the toys in toys.ts; the cat hears about
// treats on the bus.
import { emitCat } from "./bus";
import { fillBowl, placeBowl, removeBowl } from "./pet";
import { getPet, updatePet } from "./pet-store";

const spot = (): number => 0.15 + Math.random() * 0.7;

export const hasBowl = (): boolean => getPet().bowl !== null;

/** Puts a bowl on the floor unless there is one. */
export function placeBowlAction(): void {
  updatePet((p) => (p.bowl ? p : placeBowl(p, spot())));
}
export function removeBowlAction(): void {
  updatePet(removeBowl);
}
export function toggleBowlAction(): void {
  if (hasBowl()) removeBowlAction();
  else placeBowlAction();
}
/** "Feed cat": a bowl is placed if there is none, and the bowl gets its portion. */
export function feedAction(): void {
  placeBowlAction();
  updatePet((p) => fillBowl(p).pet);
}
export function treatAction(): void {
  emitCat("treat");
}
