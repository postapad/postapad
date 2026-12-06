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

/** The food bowl. Realistic: a glazed ceramic bowl in side view. Simple: a plain outline in the cat's line style. A full bowl
 * shows a heap of kibble above the rim, an empty one the dark inside and a crumb or two. */
export function Bowl({ food, art }: { food: boolean; art: CatArtStyle }) {
  if (art === "simple") {
    return (
      <svg class="cat-bowl" viewBox="0 0 40 24" aria-hidden="true" focusable="false">
        <path class="c-fill c-bowl-line" d="M3 8h34c0 9-6 14.5-17 14.5S3 17 3 8z" />
        <ellipse class="c-bowl-in" cx="20" cy="8" rx="17" ry="2.8" />
        {food ? (
          <g class="c-kibble">
            <ellipse
              class="c-kib"
              cx="17"
              cy="2.6"
              rx="2.3"
              ry="1.7"
              transform="rotate(-20 17 2.6)"
            />
            <ellipse
              class="c-kib"
              cx="23"
              cy="2.9"
              rx="2.3"
              ry="1.7"
              transform="rotate(15 23 2.9)"
            />
            <ellipse
              class="c-kib"
              cx="13"
              cy="4.6"
              rx="2.3"
              ry="1.7"
              transform="rotate(10 13 4.6)"
            />
            <ellipse
              class="c-kib"
              cx="19"
              cy="4.4"
              rx="2.3"
              ry="1.7"
              transform="rotate(-30 19 4.4)"
            />
            <ellipse
              class="c-kib"
              cx="25"
              cy="4.6"
              rx="2.3"
              ry="1.7"
              transform="rotate(25 25 4.6)"
            />
            <ellipse
              class="c-kib"
              cx="29.5"
              cy="5"
              rx="2.3"
              ry="1.7"
              transform="rotate(-10 29.5 5)"
            />
            <ellipse
              class="c-kib"
              cx="10"
              cy="6.4"
              rx="2.3"
              ry="1.7"
              transform="rotate(-25 10 6.4)"
            />
            <ellipse
              class="c-kib"
              cx="15.5"
              cy="6.6"
              rx="2.3"
              ry="1.7"
              transform="rotate(20 15.5 6.6)"
            />
            <ellipse
              class="c-kib"
              cx="21"
              cy="6.3"
              rx="2.3"
              ry="1.7"
              transform="rotate(-5 21 6.3)"
            />
            <ellipse
              class="c-kib"
              cx="26.5"
              cy="6.6"
              rx="2.3"
              ry="1.7"
              transform="rotate(30 26.5 6.6)"
            />
            <ellipse
              class="c-kib"
              cx="31"
              cy="6.4"
              rx="2.3"
              ry="1.7"
              transform="rotate(-20 31 6.4)"
            />
            <ellipse class="c-kib" cx="8" cy="8" rx="2.3" ry="1.7" transform="rotate(15 8 8)" />
            <ellipse
              class="c-kib"
              cx="13"
              cy="8.2"
              rx="2.3"
              ry="1.7"
              transform="rotate(-15 13 8.2)"
            />
            <ellipse
              class="c-kib"
              cx="18"
              cy="8.3"
              rx="2.3"
              ry="1.7"
              transform="rotate(30 18 8.3)"
            />
            <ellipse
              class="c-kib"
              cx="23"
              cy="8.1"
              rx="2.3"
              ry="1.7"
              transform="rotate(-25 23 8.1)"
            />
            <ellipse
              class="c-kib"
              cx="28"
              cy="8.3"
              rx="2.3"
              ry="1.7"
              transform="rotate(10 28 8.3)"
            />
            <ellipse
              class="c-kib"
              cx="32.5"
              cy="8"
              rx="2.3"
              ry="1.7"
              transform="rotate(-30 32.5 8)"
            />
          </g>
        ) : (
          <g class="c-crumbs">
            <circle cx="15" cy="8.4" r="1" />
            <circle cx="24" cy="7.8" r=".8" />
          </g>
        )}
        <path class="c-bowl-line c-bowl-lip" d="M3 8a17 2.8 0 0 0 34 0" />
      </svg>
    );
  }
  return (
    <svg class="cat-bowl" viewBox="0 0 40 24" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="r-bowl-g" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stop-color="#58bdb7" />
          <stop offset=".45" stop-color="#3a9a95" />
          <stop offset="1" stop-color="#25706d" />
        </linearGradient>
      </defs>
      <ellipse cx="20" cy="22.6" rx="18" ry="1.7" fill="#000" fill-opacity=".3" />
      <path
        d="M12 21.2h16l.8 2H11.2z"
        fill="#1f5c59"
        stroke="#0e3735"
        stroke-width=".6"
        stroke-linejoin="round"
      />
      <path
        d="M3 8h34c0 9-5.600 14.200-17 14.200S3 17 3 8z"
        fill="url(#r-bowl-g)"
        stroke="#0e3735"
        stroke-width=".9"
        stroke-linejoin="round"
      />
      <path
        d="M6.500 11.500q1.500 5 6.500 7"
        fill="none"
        stroke="#fff"
        stroke-opacity=".6"
        stroke-width="1.200"
        stroke-linecap="round"
      />
      <ellipse
        cx="20"
        cy="8"
        rx="17"
        ry="2.900"
        fill="#8fd6d0"
        stroke="#0e3735"
        stroke-width=".9"
      />
      <ellipse cx="20" cy="8.300" rx="15.200" ry="2.100" fill="#12302f" />
      {food ? (
        <g class="r-kibble">
          <ellipse
            class="c-kib"
            cx="17"
            cy="2.6"
            rx="2.3"
            ry="1.7"
            transform="rotate(-20 17 2.6)"
          />
          <ellipse class="c-kib" cx="23" cy="2.9" rx="2.3" ry="1.7" transform="rotate(15 23 2.9)" />
          <ellipse class="c-kib" cx="13" cy="4.6" rx="2.3" ry="1.7" transform="rotate(10 13 4.6)" />
          <ellipse
            class="c-kib"
            cx="19"
            cy="4.4"
            rx="2.3"
            ry="1.7"
            transform="rotate(-30 19 4.4)"
          />
          <ellipse class="c-kib" cx="25" cy="4.6" rx="2.3" ry="1.7" transform="rotate(25 25 4.6)" />
          <ellipse
            class="c-kib"
            cx="29.5"
            cy="5"
            rx="2.3"
            ry="1.7"
            transform="rotate(-10 29.5 5)"
          />
          <ellipse
            class="c-kib"
            cx="10"
            cy="6.4"
            rx="2.3"
            ry="1.7"
            transform="rotate(-25 10 6.4)"
          />
          <ellipse
            class="c-kib"
            cx="15.5"
            cy="6.6"
            rx="2.3"
            ry="1.7"
            transform="rotate(20 15.5 6.6)"
          />
          <ellipse class="c-kib" cx="21" cy="6.3" rx="2.3" ry="1.7" transform="rotate(-5 21 6.3)" />
          <ellipse
            class="c-kib"
            cx="26.5"
            cy="6.6"
            rx="2.3"
            ry="1.7"
            transform="rotate(30 26.5 6.6)"
          />
          <ellipse
            class="c-kib"
            cx="31"
            cy="6.4"
            rx="2.3"
            ry="1.7"
            transform="rotate(-20 31 6.4)"
          />
          <ellipse class="c-kib" cx="8" cy="8" rx="2.3" ry="1.7" transform="rotate(15 8 8)" />
          <ellipse
            class="c-kib"
            cx="13"
            cy="8.2"
            rx="2.3"
            ry="1.7"
            transform="rotate(-15 13 8.2)"
          />
          <ellipse class="c-kib" cx="18" cy="8.3" rx="2.3" ry="1.7" transform="rotate(30 18 8.3)" />
          <ellipse
            class="c-kib"
            cx="23"
            cy="8.1"
            rx="2.3"
            ry="1.7"
            transform="rotate(-25 23 8.1)"
          />
          <ellipse class="c-kib" cx="28" cy="8.3" rx="2.3" ry="1.7" transform="rotate(10 28 8.3)" />
          <ellipse
            class="c-kib"
            cx="32.5"
            cy="8"
            rx="2.3"
            ry="1.7"
            transform="rotate(-30 32.5 8)"
          />
        </g>
      ) : (
        <g fill="#8a5a2b" stroke="#4a2a10" stroke-width=".4">
          <ellipse cx="16" cy="8.700" rx="1.500" ry="1" transform="rotate(-20 16 8.700)" />
          <ellipse cx="25" cy="8" rx="1.200" ry=".9" transform="rotate(25 25 8)" />
        </g>
      )}
      <path
        d="M3.600 8.600a16.400 2.700 0 0 0 32.800 0"
        fill="none"
        stroke="#8fd6d0"
        stroke-width="1.300"
      />
      <path
        d="M3.200 8.400a16.800 2.800 0 0 0 33.600 0"
        fill="none"
        stroke="#0e3735"
        stroke-width=".7"
      />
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
