// The cat companion: wanders along the bottom edge of the window. Self-contained and cosmetic only.
// Its only input about the user is "the user is active" (timestamps); typed keys are never stored, and the
// Konami detector only compares arrow keys and B/A, outside editable elements.
import { useEffect, useReducer, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import { onCat, emitCat } from "./bus";
import { Box, CatArt, Heart } from "./CatArt";
import { CatMenuHost, closeCatMenu, onCatContext, onCatMenuKey, openCatMenu } from "./CatMenu";
import { BowlProp, PawTray, StatusCard, ToyLayer, Yarn } from "./floor-ui";
import {
  canPlay,
  catchFeather,
  eatBowl,
  giveTreat,
  isHidden,
  isHungry,
  isStuffed,
  isTired,
  isVeryHungry,
  petCat,
} from "./pet";
import { advance } from "./pet";
import { flushPet, getPet, updatePet, usePet } from "./pet-store";
import { endSession, getUi, setUi, showStatus, toys, useUi } from "./toys";
import { hasToyOut } from "./actions";
import { CAT_PX, useCatArt, useCatCoat, useCatEnabled, useCatSize } from "./enabled";
import { RealisticDefs } from "./art-realistic";
import { PARTY_MS, catReducer, initialCat, purrLevel, type TickNeeds, type ToyIn } from "./state";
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

const clampN = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const STATUS_HOVER_MS = 1000;
const NEAR_FLOOR_PX = 280;

/** What the main cat is told each frame: its needs, the bowl, the pointer and the toy in use. */
function buildNeeds(
  floor: HTMLDivElement | null,
  max: number,
  width: number,
  applied: number,
  now: number,
): TickNeeds {
  const p = getPet();
  const r = floor?.getBoundingClientRect();
  const left = r?.left ?? 0;
  const ui = getUi();
  let toy: ToyIn | null = null;
  if (ui.mode !== "off")
    toy = {
      kind: ui.mode,
      x: toys.tipX - left,
      h: toys.h,
      speed: toys.speed,
      still: now - toys.stillSince,
      near: toys.near,
      interest: 0,
    };
  else if (ui.yarn)
    toy = {
      kind: "ball",
      x: toys.ball.x + toys.ball.size / 2,
      h: 0,
      speed: Math.abs(toys.ball.vx),
      still: 0,
      near: true,
      interest: toys.ball.interest,
    };
  const nearFloor = r !== undefined && toys.py > r.top - NEAR_FLOOR_PX + width * 0.9;
  return {
    hungry: isHungry(p),
    veryHungry: isVeryHungry(p),
    stuffed: isStuffed(p),
    tired: isTired(p),
    canPlay: canPlay(p),
    bowlX: p.bowl ? p.bowl.x * max : null,
    bowlFood: p.bowl?.food ?? false,
    pointerX: nearFloor ? clampN(toys.px - left - width / 2, 0, max) : null,
    toy,
    ateApplied: applied,
  };
}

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
    far: number;
  } | null>(null);
  const suppress = useRef(false);
  const stroke = useRef({ x: 0, dir: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  const widthRef = useRef(width);
  widthRef.current = width;
  const sRef = useRef(s);
  sRef.current = s;
  const applied = useRef(0);
  const hover = useRef(0);
  const batsSeen = useRef(0);
  const catchesSeen = useRef(0);

  // Frame loop: movement only; nothing waits on it.
  useEffect(() => {
    let raf = 0;
    let prev = performance.now();
    const frame = (nowMs: number) => {
      const dt = Math.min(100, nowMs - prev);
      prev = nowMs;
      const f = floor.current;
      const max = Math.max(0, (f?.clientWidth ?? 0) - widthRef.current);
      if (sRef.current.x > max) dispatch({ type: "fit", max });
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
        needs: main
          ? buildNeeds(floor.current, max, widthRef.current, applied.current, Date.now())
          : undefined,
      });
      if (main) {
        toys.catX = sRef.current.x;
        toys.catW = widthRef.current;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [floor, main]);

  // The needs follow the clock (sleeping restores energy, play drains it); a meal finished at the bowl is applied once.
  useEffect(() => {
    if (!main) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      const cur = sRef.current;
      const ui = getUi();
      const toyOn = ui.mode !== "off" || ui.yarn;
      const pose = cur.pose;
      const playingNow =
        toyOn &&
        (pose === "run" ||
          pose === "crouch" ||
          pose === "pounce" ||
          pose === "jump" ||
          (pose === "paw" && cur.goal === "bat"));
      updatePet((p) =>
        now - p.at > 5000
          ? advance(p, now, { sleeping: false, playing: false })
          : advance(p, now, { sleeping: pose === "sleep", playing: playingNow }),
      );
      if (playingNow) {
        toys.playMs += 1000;
        toys.playKind = ui.mode !== "off" ? ui.mode : "ball";
      }
    }, 1000);
    return () => {
      window.clearInterval(id);
      flushPet();
    };
  }, [main]);
  useEffect(() => {
    if (!main || s.ate <= applied.current) return;
    applied.current = s.ate;
    updatePet(eatBowl);
  }, [main, s.ate]);
  useEffect(() => {
    if (!main || s.catches === catchesSeen.current) return;
    catchesSeen.current = s.catches;
    updatePet(catchFeather);
  }, [main, s.catches]);
  useEffect(() => {
    if (!main || s.bats === batsSeen.current) return;
    batsSeen.current = s.bats;
    const b = toys.ball;
    if (!getUi().yarn) return;
    if (reduced()) {
      b.x = clampN(b.x + s.batDir * widthRef.current * 2, 0, b.max);
      b.apply?.();
    } else b.vx = s.batDir * widthRef.current * (4 + Math.random() * 2);
    b.interest -= 1;
    if (b.interest <= 0) endSession("ball");
  }, [main, s.bats, s.batDir]);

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
      toys.px = e.clientX;
      toys.py = e.clientY;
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
      if (e === "treat") {
        const r = giveTreat(getPet(), now);
        updatePet(() => r.pet);
        const f = floor.current;
        const max = Math.max(0, (f?.clientWidth ?? 0) - widthRef.current);
        const cur = sRef.current.x;
        const x = clampN(
          cur + (cur < max / 2 ? 1 : -1) * (widthRef.current * 1.6 + Math.random() * 120),
          0,
          max,
        );
        dispatch({ type: "treat", now, x, accept: r.accepted });
      } else if (e === "pet") {
        updatePet((p) => petCat(p, now));
        dispatch({ type: "click", now, roll: Math.random() });
      } else dispatch({ type: e, now });
    });
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("pointermove", onMove, true);
      off();
    };
  }, [main, floor]);

  useEffect(
    () => () => {
      window.clearTimeout(drag.current?.timer);
      window.clearTimeout(hover.current);
    },
    [],
  );

  const actor = useRef<HTMLDivElement>(null);
  /** How far the cat can rise before its top would leave the window. */
  const room = (): number => {
    const a = actor.current;
    const f = floor.current;
    if (!a || !f) return width;
    const rest = f.getBoundingClientRect().bottom - (parseFloat(getComputedStyle(a).bottom) || 0);
    return Math.max(0, rest - a.offsetHeight - 4);
  };
  const place = (e: PointerEvent) => {
    const f = floor.current;
    if (!f) return;
    const r = f.getBoundingClientRect();
    const max = Math.max(0, f.clientWidth - width);
    dispatch({ type: "drag", x: Math.min(max, Math.max(0, e.clientX - r.left - width / 2)) });
    setLift(
      Math.min(room(), width * 0.9, Math.max(width * 0.25, r.bottom - e.clientY - width * 0.2)),
    );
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
      if (d.touch && d.far < 12) showStatus(); // a long press that did not move shows the status card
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
  const jump =
    s.pose === "jump"
      ? Math.sin(Math.PI * clampN(1 - (s.poseUntil - now) / 800, 0, 1)) *
        Math.min(width * 1.1, room())
      : 0;
  return (
    <>
      {s.treat !== null && s.eatKind === "none" && (
        <div
          class="cat-prop cat-treat"
          style={{ transform: `translateX(${s.treat + width * 0.7}px)` }}
        />
      )}
      <div
        ref={actor}
        class="cat-actor"
        data-testid={main ? "cat" : "kitten"}
        data-pose={s.pose}
        data-goal={s.goal}
        data-purr={purr}
        data-landing={s.landUntil > now}
        style={{
          width: `${width}px`,
          transform: `translate(${s.x}px, ${-(lift + jump)}px)`,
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
              far: 0,
            };
          }}
          onContextMenu={main ? (e) => onCatContext(e, "cat") : (e) => e.preventDefault()}
          onKeyDown={main ? (e) => onCatMenuKey(e, "cat") : undefined}
          onPointerEnter={(e) => {
            if (!main || e.pointerType !== "mouse") return;
            window.clearTimeout(hover.current);
            hover.current = window.setTimeout(showStatus, STATUS_HOVER_MS);
          }}
          onPointerLeave={() => window.clearTimeout(hover.current)}
          onPointerMove={(e) => {
            const dr = drag.current;
            if (dr) dr.far = Math.max(dr.far, Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy));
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
            if (main) updatePet((p) => petCat(p, Date.now()));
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
  const pet = usePet();
  const [clock, setClock] = useState(() => Date.now());
  const hidden = isHidden(pet, clock);
  const [hint, setHint] = useState(false);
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

  // The status card: shown by a hover, a long press or the command; it goes away by itself.
  const ui = useUi();
  const [statusLeft, setStatusLeft] = useState<number | null>(null);
  useEffect(() => {
    if (ui.statusReq === 0) return;
    setStatusLeft(
      clampN(toys.catX + toys.catW / 2 - 92, 4, Math.max(4, globalThis.innerWidth - 188)),
    );
    const timer = window.setTimeout(() => setStatusLeft(null), 6000);
    const off = () => setStatusLeft(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") off();
    };
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest(".cat-status, .cat-btn")) off();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [ui.statusReq]);
  // "Hide cat for 1 hour": the cat is gone until the stored time; it comes back by itself.
  useEffect(() => {
    setClock(Date.now());
    if (pet.hiddenUntil === 0) return;
    const wait = Math.max(0, pet.hiddenUntil - Date.now());
    const id = window.setTimeout(
      () => {
        setClock(Date.now());
        updatePet((p) => (p.hiddenUntil > Date.now() ? p : { ...p, hiddenUntil: 0 }));
      },
      Math.min(wait + 20, 2 ** 31 - 1),
    );
    return () => window.clearTimeout(id);
  }, [pet.hiddenUntil]);
  useEffect(() => {
    if (hidden) closeCatMenu(false);
  }, [hidden]);

  // While a toy is out, a right-click anywhere opens the toy menu (and only then is the browser menu suppressed).
  const toyOut = ui.mode !== "off" || ui.yarn;
  useEffect(() => {
    if (!toyOut) {
      setHint(false);
      return;
    }
    setHint(true);
    const timer = window.setTimeout(() => setHint(false), 4000);
    const onCtx = (e: MouseEvent) => {
      setHint(false);
      if (!hasToyOut()) return;
      const t = e.target as Element | null;
      if (t?.closest(".cat-menu, .cat-btn, .cat-bowl-btn, .cat-yarn")) return;
      e.preventDefault();
      if (e.clientX === 0 && e.clientY === 0)
        openCatMenu("tool", globalThis.innerWidth / 2, globalThis.innerHeight / 2);
      else openCatMenu("tool", e.clientX, e.clientY);
    };
    document.addEventListener("contextmenu", onCtx, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("contextmenu", onCtx, true);
    };
  }, [toyOut]);
  useEffect(() => {
    toys.px = globalThis.innerWidth / 2;
    toys.py = globalThis.innerHeight / 2;
    return () => setUi({ mode: "off", yarn: false, tray: false });
  }, []);
  useEffect(() => {
    if (import.meta.env.VITE_E2E) void import("./test-hook").then((m) => m.installCatTestHook());
  }, []);

  if (hidden) return null;
  return (
    <>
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
        <BowlProp floor={floor} px={px} art={art} />
        {ui.yarn && <Yarn floor={floor} px={px} />}
        <Critter main px={px} floor={floor} />
        {Array.from({ length: kittens }, (_, i) => (
          <Critter key={i} main={false} px={px} floor={floor} />
        ))}
        <PawTray />
      </div>
      <CatMenuHost />
      {hint && (
        <div class="cat-hint-wrap" style={{ "--cat-w": `${px}px` }}>
          <div class="cat-hint" role="status" data-testid="cat-hint">
            {t("cat.hint.putAway", "Right-click or Esc to put away")}
          </div>
        </div>
      )}
      {ui.mode !== "off" && <ToyLayer mode={ui.mode} px={px} />}
      {statusLeft !== null && (
        <div class="cat-status-wrap" style={{ "--cat-w": `${px}px` }}>
          <StatusCard left={statusLeft} />
        </div>
      )}
    </>
  );
}
