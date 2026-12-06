// The cat companion: wanders along the bottom edge of the window. Self-contained and cosmetic only.
// Its only input about the user is "the user is active" (timestamps); typed keys are never stored, and the
// Konami detector only compares arrow keys and B/A, outside editable elements.
import { useEffect, useReducer, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import { onCat, emitCat } from "./bus";
import { Bowl, Box, CatArt, Heart } from "./CatArt";
import { CAT_PX, useCatArt, useCatCoat, useCatEnabled, useCatSize } from "./enabled";
import { RealisticDefs } from "./art-realistic";
import { PARTY_MS, catReducer, initialCat, purrLevel } from "./state";
import "./cat.css";

const KONAMI = [
  "ArrowUp",
  "ArrowUp",
  "ArrowDown",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowLeft",
  "ArrowRight",
  "b",
  "a",
];
const HOLD_MS = 450; // touch: long-press before the cat is picked up
const MOVE_PX = 6; // mouse: movement before a press becomes a pick-up

function editable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName !== "INPUT") return false;
  return !["button", "checkbox", "radio", "range", "submit", "reset", "color", "file"].includes(
    (el as HTMLInputElement).type,
  );
}

const reduced = (): boolean => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
const isNight = (d: Date): boolean => d.getHours() < 5;

function Critter({
  main,
  px,
  floor,
}: {
  main: boolean;
  px: number;
  floor: { current: HTMLDivElement | null };
}) {
  const art = useCatArt();
  const width = main ? px : Math.round(px * 0.55);
  const [s, dispatch] = useReducer(catReducer, undefined, () =>
    initialCat(
      Date.now(),
      Math.max(
        0,
        Math.random() * (globalThis.innerWidth - width) * (main ? 0.4 : 1) +
          (main ? globalThis.innerWidth * 0.3 : 0),
      ),
    ),
  );
  const [lift, setLift] = useState(0);
  const drag = useRef<{
    id: number;
    sx: number;
    sy: number;
    grabbed: boolean;
    touch: boolean;
    timer: number;
  } | null>(null);
  const suppress = useRef(false);
  const stroke = useRef({ x: 0, dir: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  const widthRef = useRef(width);
  widthRef.current = width;

  // Frame loop: movement only; nothing waits on it.
  useEffect(() => {
    let raf = 0;
    let prev = performance.now();
    const frame = (nowMs: number) => {
      const dt = Math.min(100, nowMs - prev);
      prev = nowMs;
      const f = floor.current;
      const max = Math.max(0, (f?.clientWidth ?? 0) - widthRef.current);
      dispatch({
        type: "tick",
        now: Date.now(),
        dt,
        max,
        speed: widthRef.current * 0.9,
        roll: Math.random(),
        roll2: Math.random(),
        night: isNight(new Date()),
        still: reduced(),
      });
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [floor]);

  // Activity (timestamps only) and, for the main cat, commands and pointer play.
  useEffect(() => {
    if (!main) return;
    let lastKey = 0;
    const onKey = () => {
      const now = Date.now();
      if (now - lastKey < 250) return;
      lastKey = now;
      dispatch({ type: "activity", now, roll: Math.random() });
    };
    const onPointer = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest(".cat-floor")) return; // touching the cat is not "away" activity
      dispatch({ type: "activity", now: Date.now(), roll: Math.random() });
    };
    const w = { x: 0, dir: 0, revs: [] as number[] };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.buttons !== 0) return;
      const dx = e.clientX - w.x;
      if (Math.abs(dx) < 6) return;
      const dir = Math.sign(dx);
      w.x = e.clientX;
      const now = Date.now();
      if (w.dir !== 0 && dir !== w.dir) w.revs.push(now);
      w.dir = dir;
      w.revs = w.revs.filter((r) => now - r <= 700);
      if (w.revs.length < 5) return;
      w.revs = [];
      const f = floor.current;
      if (!f) return;
      const r = f.getBoundingClientRect();
      if (e.clientY < r.bottom - 280) return; // only near the floor
      dispatch({ type: "wiggle", now, px: e.clientX - r.left - widthRef.current / 2 });
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("pointermove", onMove, true);
    const off = onCat((e) => {
      const now = Date.now();
      dispatch({ type: e, now });
    });
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("pointermove", onMove, true);
      off();
    };
  }, [main, floor]);

  useEffect(() => () => window.clearTimeout(drag.current?.timer), []);

  const place = (e: PointerEvent) => {
    const f = floor.current;
    if (!f) return;
    const r = f.getBoundingClientRect();
    const max = Math.max(0, f.clientWidth - width);
    dispatch({ type: "drag", x: Math.min(max, Math.max(0, e.clientX - r.left - width / 2)) });
    setLift(Math.min(width * 0.9, Math.max(width * 0.25, r.bottom - e.clientY - width * 0.2)));
  };
  const grab = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.grabbed) return;
    d.grabbed = true;
    window.clearTimeout(d.timer);
    try {
      btn.current?.setPointerCapture(d.id);
    } catch {
      /* capture is only a nicety */
    }
    dispatch({ type: "grab", now: Date.now() });
    place(e);
  };
  const release = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    window.clearTimeout(d.timer);
    if (d.grabbed) {
      suppress.current = true;
      setTimeout(() => (suppress.current = false), 0);
      setLift(0);
      dispatch({ type: "drop", now: Date.now() });
    }
  };

  const now = Date.now();
  const purr = purrLevel(s, now);
  const d = new Date(now);
  const hearts = purr === 2 ? 5 : purr === 1 ? 3 : 0;
  const hasBox = s.box !== null;
  return (
    <>
      {s.bowl !== null && (
        <div class="cat-prop" style={{ transform: `translateX(${s.bowl + width * 0.55}px)` }}>
          <Bowl />
        </div>
      )}
      <div
        class="cat-actor"
        data-testid={main ? "cat" : "kitten"}
        data-pose={s.pose}
        data-purr={purr}
        data-landing={s.landUntil > now}
        style={{
          width: `${width}px`,
          transform: `translate(${s.x}px, ${-lift}px)`,
        }}
      >
        <button
          ref={btn}
          type="button"
          class="cat-btn"
          data-testid={main ? "cat-button" : "kitten-button"}
          aria-label={t("cat.pet", "Cat — pet")}
          style={{ transform: `scaleX(${s.dir})` }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            const touch = e.pointerType !== "mouse";
            try {
              e.currentTarget.setPointerCapture(e.pointerId); // keep the moves coming even when the pointer flicks away
            } catch {
              /* capture is only a nicety */
            }
            const timer = touch ? window.setTimeout(() => grab(e), HOLD_MS) : 0;
            drag.current = {
              id: e.pointerId,
              sx: e.clientX,
              sy: e.clientY,
              grabbed: false,
              touch,
              timer,
            };
          }}
          onPointerMove={(e) => {
            const dr = drag.current;
            if (dr?.grabbed) {
              place(e);
              return;
            }
            if (dr && !dr.touch && Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy) > MOVE_PX) {
              grab(e);
              return;
            }
            if (dr?.touch && Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy) > 10)
              window.clearTimeout(dr.timer);
            // Stroking: the pointer going back and forth over the cat.
            const dx = e.clientX - stroke.current.x;
            if (Math.abs(dx) < 5) return;
            const dir = Math.sign(dx);
            if (stroke.current.dir !== 0 && dir !== stroke.current.dir)
              dispatch({ type: "stroke", now: Date.now() });
            stroke.current = { x: e.clientX, dir };
          }}
          onPointerUp={release}
          onPointerCancel={release}
          onLostPointerCapture={release}
          onClick={() => {
            if (suppress.current) return;
            dispatch({ type: "click", now: Date.now(), roll: Math.random() });
          }}
          onDblClick={() => dispatch({ type: "dblclick", now: Date.now(), roll: Math.random() })}
        >
          <CatArt art={art} hat={d.getMonth() === 11} />
        </button>
        {hearts > 0 && (
          <div class="cat-hearts" key={s.pets} data-testid={main ? "cat-purr" : undefined}>
            {Array.from({ length: hearts }, (_, i) => (
              <span key={i} style={{ "--i": i }}>
                <Heart />
              </span>
            ))}
          </div>
        )}
      </div>
      {hasBox && (
        <div
          class="cat-prop cat-prop-front"
          style={{
            transform: `translateX(${(s.box ?? 0) - width * 0.1}px)`,
            width: `${width * 1.2}px`,
          }}
        >
          <Box art={art} />
        </div>
      )}
    </>
  );
}

/** Entry point: renders nothing (no listeners, no timers, no frame loop) while the cat is turned off. */
export function Cat() {
  return useCatEnabled() ? <Floor /> : null;
}

function Floor() {
  const size = useCatSize();
  const art = useCatArt();
  const coat = useCatCoat();
  const px = CAT_PX[size];
  const floor = useRef<HTMLDivElement>(null);
  const [kittens, setKittens] = useState(0);
  const partyTimer = useRef(0);

  useEffect(() => {
    let idx = 0;
    const onKey = (e: KeyboardEvent) => {
      if (editable(e.target)) {
        idx = 0;
        return;
      }
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      idx = k === KONAMI[idx] ? idx + 1 : k === KONAMI[0] ? 1 : 0;
      if (idx === KONAMI.length) {
        idx = 0;
        emitCat("party");
      }
    };
    document.addEventListener("keydown", onKey);
    const off = onCat((e) => {
      if (e !== "party") return;
      setKittens(2 + (Math.random() < 0.5 ? 1 : 0));
      window.clearTimeout(partyTimer.current);
      partyTimer.current = window.setTimeout(() => setKittens(0), PARTY_MS);
    });
    return () => {
      document.removeEventListener("keydown", onKey);
      off();
      window.clearTimeout(partyTimer.current);
    };
  }, []);

  return (
    <div
      ref={floor}
      class="cat-floor"
      data-testid="cat-floor"
      data-party={kittens > 0}
      data-art={art}
      data-coat={coat}
      data-size={size}
      style={{ "--cat-w": `${px}px` }}
    >
      {art === "realistic" && <RealisticDefs />}
      <Critter main px={px} floor={floor} />
      {Array.from({ length: kittens }, (_, i) => (
        <Critter key={i} main={false} px={px} floor={floor} />
      ))}
    </div>
  );
}
