// Browser-test builds only (VITE_E2E=1, imported behind that flag by the floor): lets a test set the cat's needs, so
// nothing has to wait for real hours.
import { withNeeds, type PetState } from "./pet";
import { flushPet, getPet, updatePet } from "./pet-store";

export interface CatTestHook {
  setNeeds(n: { hunger?: number; energy?: number; affection?: number }): void;
  setHiddenUntil(t: number): void;
  get(): PetState;
}

export function installCatTestHook(): void {
  const hook: CatTestHook = {
    setNeeds(n) {
      updatePet((p) => withNeeds(p, n));
      flushPet();
    },
    setHiddenUntil(t) {
      updatePet((p) => ({ ...p, hiddenUntil: t }));
      flushPet();
    },
    get: getPet,
  };
  (globalThis as unknown as { __postapadCatTest: CatTestHook }).__postapadCatTest = hook;
}
