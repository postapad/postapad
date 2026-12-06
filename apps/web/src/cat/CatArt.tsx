// Shared pieces of the cat's world (hearts, bowl, box) and the switch between the two drawing styles.
import type { CatArt as CatArtStyle } from "@postapad/core";
import { RealBox, RealisticCat } from "./art-realistic";
import { SimpleCat } from "./art-simple";

/** Both styles take the same props and honour the same data-pose / data-purr attributes of the wrapper. */
export function CatArt({ art, hat }: { art: CatArtStyle; hat: boolean }) {
  return art === "simple" ? <SimpleCat hat={hat} /> : <RealisticCat hat={hat} />;
}

export function Heart() {
  return (
    <svg class="cat-heart" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 10.5C1.5 7.2 1 4.4 2.6 3c1.4-1.1 2.8-.5 3.4.7.6-1.2 2-1.8 3.4-.7C11 4.4 10.5 7.2 6 10.5z" />
    </svg>
  );
}

export function Bowl({ food }: { food: boolean }) {
  return (
    <svg class="cat-bowl" viewBox="0 0 40 24" aria-hidden="true" focusable="false">
      <path class="c-fill" d="M3 8h34c0 9-6 14-17 14S3 17 3 8z" />
      {food && <path class="c-food" d="M8 8q4-6 8 0t8 0 8 0z" />}
    </svg>
  );
}

export function Box({ art }: { art: CatArtStyle }) {
  if (art === "realistic") return <RealBox />;
  return (
    <svg class="cat-box" viewBox="0 0 100 60" aria-hidden="true" focusable="false">
      <path class="c-box-front" d="M6 8h88l-4 50H10z" />
      <path class="c-box-flap" d="M6 8L0 2h30l6 6zM94 8l6-6H70l-6 6z" />
      <path class="c-box-tape" d="M44 8h12v14H44z" />
    </svg>
  );
}
