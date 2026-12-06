// The cat companion: a small strip at the bottom of the sidebar. Self-contained and cosmetic only.
// Input is "the user is active" (timestamps); keys and text are never read or stored.
import { useEffect, useReducer, useRef } from "preact/hooks";
import { t } from "../i18n";
import { useCatEnabled } from "./enabled";
import { LINE_COUNT, catReducer, initialCat, type CatPose } from "./state";
import "./cat.css";

const TICK_MS = 1000;

function lines(): string[] {
  return [
    t("cat.line.1", "Mrrp."),
    t("cat.line.2", "Take your time. I'll nap."),
    t("cat.line.3", "Nice words. Very tasty."),
    t("cat.line.4", "Is it dinner time?"),
    t("cat.line.5", "I am supervising."),
    t("cat.line.6", "Another note? Wonderful."),
    t("cat.line.7", "Purr purr."),
    t("cat.line.8", "Don't forget to stretch."),
  ].slice(0, LINE_COUNT);
}

function CatArt({ pose }: { pose: CatPose }) {
  return (
    <svg
      class="cat-art"
      viewBox="0 0 56 48"
      width="52"
      height="44"
      aria-hidden="true"
      focusable="false"
    >
      {pose === "sleeping" ? (
        <g class="cat-curled">
          <path
            class="cat-fill"
            d="M6 38c0-10 8-16 20-16s24 6 24 16c0 4-4 6-8 6H14c-5 0-8-2-8-6z"
          />
          <path class="cat-fill cat-tail-curl" d="M10 40c-4-2-4-8 2-8" fill="none" />
          <circle class="cat-fill" cx="36" cy="30" r="9" />
          <path class="cat-fill" d="M29 24l1-8 6 5zM43 24l-1-8-6 5z" />
          <path class="cat-line" d="M31 31q2 2 4 0M38 31q2 2 4 0" fill="none" />
          <text class="cat-z cat-z1" x="40" y="14">
            z
          </text>
          <text class="cat-z cat-z2" x="47" y="8">
            z
          </text>
        </g>
      ) : (
        <g class="cat-sit">
          <g class="cat-tail">
            <path class="cat-fill" d="M40 40c10 0 12-10 7-16" fill="none" stroke-width="4" />
          </g>
          <path class="cat-fill" d="M16 44c-2-12 2-22 12-22s14 10 12 22z" />
          <g class="cat-head">
            <path class="cat-fill cat-ear" d="M17 16l1-12 8 7z" />
            <path class="cat-fill cat-ear" d="M39 16l-1-12-8 7z" />
            <ellipse class="cat-fill" cx="28" cy="20" rx="12" ry="10" />
            <g class="cat-eyes">
              <ellipse
                class="cat-eye"
                cx="23"
                cy="19"
                rx="1.8"
                ry={pose === "watching" ? 2.8 : 2.2}
              />
              <ellipse
                class="cat-eye"
                cx="33"
                cy="19"
                rx="1.8"
                ry={pose === "watching" ? 2.8 : 2.2}
              />
            </g>
            <path class="cat-nose" d="M26.5 23h3l-1.5 1.8z" />
            <path
              class="cat-line"
              d="M28 24.8v1.2M25 26.5q3 2 6 0M13 22l6 1M13 26l6-1M43 22l-6 1M43 26l-6-1"
              fill="none"
            />
          </g>
        </g>
      )}
    </svg>
  );
}

function CatBody() {
  const [s, dispatch] = useReducer(catReducer, undefined, () => initialCat(Date.now()));
  const last = useRef(0);

  useEffect(() => {
    const onKey = () => {
      const now = Date.now();
      if (now - last.current < 250) return; // cosmetic: no need to react to every key
      last.current = now;
      dispatch({ type: "activity", now, typing: true });
    };
    const onPointer = () => dispatch({ type: "activity", now: Date.now(), typing: false });
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    const timer = setInterval(() => dispatch({ type: "tick", now: Date.now() }), TICK_MS);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      clearInterval(timer);
    };
  }, []);

  const purring = s.purrUntil !== 0;
  const all = lines();
  const speech = s.bubble !== null ? (all[s.bubble] ?? "") : purring ? t("cat.purr", "Purr…") : "";

  return (
    <div
      class="cat-strip"
      data-testid="cat"
      data-pose={s.pose}
      data-purring={purring ? "true" : "false"}
    >
      <button
        type="button"
        class="cat-btn"
        data-testid="cat-button"
        aria-label={t("cat.pet", "Cat — pet")}
        onClick={() => {
          dispatch({
            type: "pet",
            now: Date.now(),
            roll: Math.random(),
            pick: Math.floor(Math.random() * LINE_COUNT),
          });
        }}
      >
        <CatArt pose={s.pose} />
        {purring && (
          <svg
            class="cat-heart"
            data-testid="cat-purr"
            viewBox="0 0 12 12"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <path d="M6 10.5C1.5 7.2 1 4.4 2.6 3c1.4-1.1 2.8-.5 3.4.7.6-1.2 2-1.8 3.4-.7C11 4.4 10.5 7.2 6 10.5z" />
          </svg>
        )}
      </button>
      <div
        class="cat-bubble"
        data-testid="cat-bubble"
        aria-live="polite"
        data-empty={speech === ""}
      >
        {speech}
      </div>
    </div>
  );
}

/** Entry point: renders nothing (no listeners, no timers) while the cat is turned off. */
export function Cat() {
  return useCatEnabled() ? <CatBody /> : null;
}
