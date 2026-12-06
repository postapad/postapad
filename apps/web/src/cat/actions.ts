// What the commands and the tray do. The bowl lives in the pet state; the toys in toys.ts; the cat hears about
// treats on the bus.
import { emitCat } from "./bus";
import { setSettingsDialogOpen } from "../settings/ui";
import { fillBowl, hideCat, placeBowl, removeBowl, showCat } from "./pet";
import { getPet, updatePet } from "./pet-store";
import { getUi, setToyMode, setYarn } from "./toys";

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
export const petAction = (): void => emitCat("pet");

/** "Hide cat for 1 hour": the toys go away too; the cat comes back by itself. */
export function hideCatAction(): void {
  putAwayToyAction();
  updatePet((p) => hideCat(p, Date.now()));
}
export const showCatAction = (): void => void updatePet(showCat);
/** "Summon cat" also ends a hide. */
export function callCatAction(): void {
  showCatAction();
  emitCat("summon");
}

export const hasToyOut = (): boolean => getUi().mode !== "off" || getUi().yarn;
/** Ends the wand or laser and takes the yarn away. */
export function putAwayToyAction(): void {
  setToyMode("off");
  setYarn(false);
}

/** Opens Settings and brings the Fun section (where the cat lives) into view. */
export function openCatSettings(): void {
  setSettingsDialogOpen(true);
  const go = (left: number) => {
    const el = document.getElementById("settings-fun");
    if (el) el.scrollIntoView({ block: "start" });
    else if (left > 0) window.setTimeout(() => go(left - 1), 60);
  };
  window.setTimeout(() => go(10), 30);
}
