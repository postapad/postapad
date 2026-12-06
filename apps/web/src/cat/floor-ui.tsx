// The parts of the cat floor that are not the cat: the toys (wand rope, laser dot, yarn ball), the bowl, the tray
// opened from the paw button and the status card.
import type { RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import { feedAction, hasBowl, removeBowlAction, toggleBowlAction, treatAction } from "./actions";
import type { CatArt as CatArtStyle } from "@postapad/core";
import { Bowl } from "./CatArt";
import { isCatMenuOpen, onCatContext, onCatMenuKey } from "./CatMenu";
import { fillBowl, fullness, moveBowl } from "./pet";
import { getPet, updatePet, usePet } from "./pet-store";
import {
  IDLE_OFF_MS,
  setToyMode,
  setUi,
  showStatus,
  toggleToy,
  toggleYarn,
  toys,
  useUi,
} from "./toys";

const reduced = (): boolean => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

const ROPE_POINTS = 8;

/** The wand (a feather on a verlet rope hanging from the pointer) or the laser dot. It never takes the pointer. */
export function ToyLayer({ mode, px }: { mode: "wand" | "laser"; px: number }) {
  const rope = useRef<SVGPolylineElement>(null);
  const feather = useRef<SVGGElement>(null);
  const dot = useRef<SVGCircleElement>(null);
  useEffect(() => {
    const still = reduced();
    const seg = Math.max(8, px * 0.15);
    const pts = Array.from({ length: ROPE_POINTS }, () => ({ x: 0, y: 0, ox: 0, oy: 0 }));
    const hang = () => {
      pts.forEach((p, i) => {
        p.x = p.ox = toys.px;
        p.y = p.oy = toys.py + i * seg;
      });
    };
    hang();
    let prevTx = toys.px;
    let prevTy = toys.py;
    let raf = 0;
    let prev = performance.now();
    toys.moved = Date.now();
    toys.stillSince = Date.now();

    const publish = (dt: number) => {
      const tip = pts[ROPE_POINTS - 1]!;
      const tx = mode === "wand" ? tip.x : toys.px;
      const ty = mode === "wand" ? tip.y : toys.py;
      const v = Math.hypot(tx - prevTx, ty - prevTy) / Math.max(0.001, dt);
      toys.speed = toys.speed * 0.8 + v * 0.2;
      if (toys.speed > 15) toys.stillSince = Date.now();
      prevTx = tx;
      prevTy = ty;
      toys.tipX = tx;
      toys.tipY = ty;
      if (mode === "wand") {
        toys.h = Math.max(0, globalThis.innerHeight - ty);
        toys.near = toys.h < px * 3.2;
      } else {
        toys.h = 0;
        toys.near = true;
      }
    };
    const draw = () => {
      if (mode === "wand") {
        rope.current?.setAttribute(
          "points",
          pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "),
        );
        const a = pts[ROPE_POINTS - 2]!;
        const b = pts[ROPE_POINTS - 1]!;
        const ang = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI - 90;
        feather.current?.setAttribute(
          "transform",
          `translate(${b.x.toFixed(1)} ${b.y.toFixed(1)}) rotate(${ang.toFixed(1)}) scale(${(px / 100).toFixed(2)})`,
        );
      } else {
        dot.current?.setAttribute("cx", toys.px.toFixed(1));
        dot.current?.setAttribute("cy", String(globalThis.innerHeight - 7));
      }
    };
    const onMove = (e: PointerEvent) => {
      toys.moved = Date.now();
      if (!still) return;
      toys.px = e.clientX;
      toys.py = e.clientY;
      hang();
      publish(0.05);
      draw();
    };
    const frame = (nowMs: number) => {
      const dt = Math.min(0.05, (nowMs - prev) / 1000);
      prev = nowMs;
      if (dt > 0) {
        const first = pts[0]!;
        first.x = toys.px;
        first.y = toys.py;
        for (let i = 1; i < ROPE_POINTS; i++) {
          const p = pts[i]!;
          const vx = (p.x - p.ox) * 0.985;
          const vy = (p.y - p.oy) * 0.985;
          p.ox = p.x;
          p.oy = p.y;
          p.x += vx;
          p.y += vy + 1500 * dt * dt;
        }
        for (let k = 0; k < 6; k++) {
          pts[0]!.x = toys.px;
          pts[0]!.y = toys.py;
          for (let i = 1; i < ROPE_POINTS; i++) {
            const a = pts[i - 1]!;
            const b = pts[i]!;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const d = Math.hypot(dx, dy) || 0.001;
            const diff = (d - seg) / d;
            if (i === 1) {
              b.x -= dx * diff;
              b.y -= dy * diff;
            } else {
              a.x += dx * diff * 0.5;
              a.y += dy * diff * 0.5;
              b.x -= dx * diff * 0.5;
              b.y -= dy * diff * 0.5;
            }
          }
        }
        publish(dt);
        draw();
      }
      if (Date.now() - toys.moved > IDLE_OFF_MS) setToyMode("off");
      else raf = requestAnimationFrame(frame);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isCatMenuOpen()) setToyMode("off");
    };
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("keydown", onKey, true);
    let idle = 0;
    if (still) {
      publish(0.05);
      draw();
      idle = window.setInterval(() => {
        if (Date.now() - toys.moved > IDLE_OFF_MS) setToyMode("off");
      }, 5000);
    } else raf = requestAnimationFrame(frame);
    return () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("keydown", onKey, true);
      cancelAnimationFrame(raf);
      window.clearInterval(idle);
      toys.near = false;
    };
  }, [mode, px]);

  return (
    <svg
      class="cat-toylayer"
      data-testid={mode === "wand" ? "cat-wand" : "cat-laser"}
      aria-hidden="true"
      focusable="false"
    >
      {mode === "wand" ? (
        <>
          <polyline ref={rope} class="cat-rope" fill="none" />
          <g ref={feather}>
            <path class="cat-feather-vane" d="M0 0C-9 8 -10 26 0 44C10 26 9 8 0 0Z" />
            <path class="cat-feather-quill" d="M0 -3V38M0 12l-5 5M0 20l5 5M0 28l-4 4" />
          </g>
        </>
      ) : (
        <circle ref={dot} class="cat-laser" r={Math.max(4, px * 0.05)} />
      )}
    </svg>
  );
}

/** The yarn ball: drag it along the floor and let go to throw it. Friction and bouncing at the edges. */
export function Yarn({ floor, px }: { floor: RefObject<HTMLDivElement>; px: number }) {
  const el = useRef<HTMLDivElement>(null);
  const size = Math.round(px * 0.3);
  useEffect(() => {
    const b = toys.ball;
    const still = reduced();
    b.size = size;
    const W = () => floor.current?.clientWidth ?? 0;
    b.max = Math.max(0, W() - size);
    if (b.x < 0) b.x = clamp(Math.random() * b.max, 0, b.max);
    let rot = (b.x / size) * 57;
    const apply = () => {
      if (el.current)
        el.current.style.transform = `translateX(${b.x.toFixed(1)}px) rotate(${rot.toFixed(0)}deg)`;
    };
    b.apply = apply;
    apply();
    let raf = 0;
    let prev = performance.now();
    const frame = (nowMs: number) => {
      const dt = Math.min(0.05, (nowMs - prev) / 1000);
      prev = nowMs;
      b.max = Math.max(0, W() - size);
      if (!b.drag && b.vx !== 0) {
        b.x += b.vx * dt;
        rot += ((b.vx * dt) / size) * 57;
        b.vx *= Math.exp(-1.7 * dt);
        if (b.x < 0) {
          b.x = 0;
          b.vx = -b.vx * 0.6;
        } else if (b.x > b.max) {
          b.x = b.max;
          b.vx = -b.vx * 0.6;
        }
        if (Math.abs(b.vx) < 6) b.vx = 0;
        apply();
      }
      raf = requestAnimationFrame(frame);
    };
    if (!still) raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      b.apply = null;
    };
  }, [floor, size]);

  const drag = useRef<{ t: number; x: number; samples: { t: number; x: number }[] } | null>(null);
  const at = (e: PointerEvent): number => {
    const r = floor.current?.getBoundingClientRect();
    return clamp(e.clientX - (r?.left ?? 0) - size / 2, 0, toys.ball.max);
  };
  return (
    <div
      ref={el}
      class="cat-prop cat-yarn"
      data-testid="cat-yarn"
      onContextMenu={(e) => onCatContext(e, "yarn")}
      style={{ width: `${size}px`, height: `${size}px` }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        toys.ball.drag = true;
        toys.ball.vx = 0;
        drag.current = { t: 0, x: 0, samples: [{ t: performance.now(), x: at(e) }] };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        toys.ball.x = at(e);
        d.samples = [
          ...d.samples.filter((s) => performance.now() - s.t < 120),
          { t: performance.now(), x: toys.ball.x },
        ];
        toys.ball.apply?.();
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        toys.ball.drag = false;
        if (!d) return;
        const first = d.samples[0]!;
        const last = d.samples[d.samples.length - 1]!;
        const dt = (last.t - first.t) / 1000;
        const v = dt > 0.01 ? clamp((last.x - first.x) / dt, -2600, 2600) : 0;
        toys.ball.interest = 8;
        if (reduced()) {
          toys.ball.x = clamp(toys.ball.x + v * 0.35, 0, toys.ball.max);
          toys.ball.apply?.();
        } else toys.ball.vx = v;
      }}
      onPointerCancel={() => {
        drag.current = null;
        toys.ball.drag = false;
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle class="cat-yarn-ball" cx="11" cy="11" r="9.5" />
        <path
          class="cat-yarn-line"
          d="M3.200 7.500c5 3.500 11 3.500 15.600 0M2 12c6 3.600 12 3.600 18 0M4.500 16.500c4 2.200 8.500 2.200 12.500 0M7.500 2.600c-2.600 5.500-2.600 11.500 0 16.800M14 2.200c3 5.500 3 11.800 0 17"
        />
        <path class="cat-yarn-shine" d="M6 6.500q2-3 5-3.200" />
        <path
          class="cat-yarn-thread"
          d="M17.500 17.500c2.500 1.500 3.500 2 4.200 4.200c.4 1.400-1.600 1.800-2.200.4"
        />
      </svg>
    </div>
  );
}

/** The bowl: click to fill, drag along the floor to move, drag off the floor to take it away. */
export function BowlProp({
  floor,
  px,
  art,
}: {
  floor: RefObject<HTMLDivElement>;
  px: number;
  art: CatArtStyle;
}) {
  const pet = usePet();
  const bowl = pet.bowl;
  const [shake, setShake] = useState(0);
  const [lift, setLift] = useState<number | null>(null);
  const drag = useRef<{ sx: number; sy: number; moved: boolean; off: boolean } | null>(null);
  const suppress = useRef(false);
  if (!bowl) return null;
  const move = (e: PointerEvent): boolean => {
    const f = floor.current;
    if (!f) return false;
    const r = f.getBoundingClientRect();
    const max = Math.max(1, f.clientWidth - px);
    const frac = clamp((e.clientX - r.left - px * 0.775) / max, 0, 1);
    updatePet((p) => moveBowl(p, frac));
    return e.clientY < r.top - 24;
  };
  return (
    <div
      class="cat-prop cat-bowl-prop"
      style={{
        "--bx": String(bowl.x),
        transform: lift === null ? undefined : `translateY(${-lift}px)`,
      }}
    >
      <button
        type="button"
        class="cat-bowl-btn"
        data-testid="cat-bowl"
        onContextMenu={(e) => onCatContext(e, "bowl")}
        onKeyDown={(e) => onCatMenuKey(e, "bowl")}
        data-food={bowl.food}
        data-shake={shake}
        data-lifted={lift !== null}
        aria-label={
          bowl.food
            ? t("cat.bowlFull", "Food bowl, full")
            : t("cat.bowlEmpty", "Food bowl, empty: click to fill")
        }
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { sx: e.clientX, sy: e.clientY, moved: false, off: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 6) return;
          d.moved = true;
          d.off = move(e);
          setLift(d.off ? Math.max(0, d.sy - e.clientY) : 0);
        }}
        onPointerUp={() => {
          const d = drag.current;
          drag.current = null;
          setLift(null);
          if (!d?.moved) return;
          suppress.current = true;
          setTimeout(() => (suppress.current = false), 0);
          if (d.off) removeBowlAction();
        }}
        onPointerCancel={() => {
          drag.current = null;
          setLift(null);
        }}
        onClick={() => {
          if (suppress.current) return;
          const filled = fillBowl(getPet()).filled;
          if (filled) updatePet((p) => fillBowl(p).pet);
          else setShake((n) => n + 1);
        }}
      >
        <Bowl food={bowl.food} art={art} />
      </button>
    </div>
  );
}

function Bar({
  id,
  label,
  value,
  icon,
}: {
  id: string;
  label: string;
  value: number;
  icon: string;
}) {
  return (
    <div class="cat-stat">
      <svg viewBox="0 0 16 16" class="cat-stat-icon" aria-hidden="true" focusable="false">
        <path d={icon} />
      </svg>
      <span class="cat-stat-label">{label}</span>
      <div
        class="cat-bar"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(value)}
        data-testid={`cat-bar-${id}`}
      >
        <div class="cat-bar-fill" style={{ width: `${Math.round(value)}%` }} />
      </div>
    </div>
  );
}

const ICON_FOOD = "M2 7h12c0 4-2.6 7-6 7S2 11 2 7zM5 5c0-1.5 1-1.5 1-3M9 5c0-1.5 1-1.5 1-3";
const ICON_ENERGY = "M9 1L3 9h4l-1 6 6-8H8z";
const ICON_HEART =
  "M8 14C2 10 1 6.500 3 4.500c1.500-1.500 3.500-.800 5 1 1.500-1.800 3.500-2.500 5-1 2 2 1 5.500-5 9.500z";

/** Three bars: fullness (100 - hunger), energy, affection. */
export function StatusCard({ left }: { left: number }) {
  const p = usePet();
  return (
    <div
      class="cat-status"
      data-testid="cat-status"
      role="group"
      aria-label={t("cat.status", "Cat status")}
      style={{ left: `${left}px` }}
    >
      <Bar
        id="fullness"
        label={t("cat.stat.fullness", "Fullness")}
        value={fullness(p)}
        icon={ICON_FOOD}
      />
      <Bar id="energy" label={t("cat.stat.energy", "Energy")} value={p.energy} icon={ICON_ENERGY} />
      <Bar
        id="affection"
        label={t("cat.stat.affection", "Affection")}
        value={p.affection}
        icon={ICON_HEART}
      />
    </div>
  );
}

/** The paw button at the right end of the floor and the tray it opens. */
export function PawTray() {
  const ui = useUi();
  const pet = usePet();
  useEffect(() => {
    if (!ui.tray) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest(".cat-tray, .cat-paw")) setUi({ tray: false });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setUi({ tray: false });
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [ui.tray]);
  const item = (id: string, label: string, run: () => void, pressed?: boolean) => (
    <button
      type="button"
      class="cat-tray-item"
      data-testid={`cat-tray-${id}`}
      aria-pressed={pressed}
      onClick={() => {
        run();
        setUi({ tray: false });
      }}
    >
      {label}
    </button>
  );
  return (
    <>
      <button
        type="button"
        class="cat-paw"
        data-testid="cat-tray-button"
        aria-label={t("cat.tray", "Cat toys and food")}
        aria-expanded={ui.tray}
        onClick={() => setUi({ tray: !ui.tray })}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <ellipse cx="12" cy="16.500" rx="5" ry="4" />
          <ellipse cx="5.500" cy="10" rx="2" ry="2.600" />
          <ellipse cx="9.500" cy="5.800" rx="2" ry="2.700" />
          <ellipse cx="14.500" cy="5.800" rx="2" ry="2.700" />
          <ellipse cx="18.500" cy="10" rx="2" ry="2.600" />
        </svg>
      </button>
      {ui.tray && (
        <div
          class="cat-tray"
          data-testid="cat-tray"
          role="group"
          aria-label={t("cat.tray", "Cat toys and food")}
        >
          {item(
            "bowl",
            pet.bowl ? t("cat.tray.removeBowl", "Remove bowl") : t("cat.tray.bowl", "Place bowl"),
            toggleBowlAction,
          )}
          {pet.bowl && item("fill", t("cat.tray.feed", "Fill bowl"), feedAction)}
          {item("treat", t("cat.tray.treat", "Treat"), treatAction)}
          {item(
            "wand",
            t("cat.tray.wand", "Teaser wand"),
            () => toggleToy("wand"),
            ui.mode === "wand",
          )}
          {item(
            "laser",
            t("cat.tray.laser", "Laser dot"),
            () => toggleToy("laser"),
            ui.mode === "laser",
          )}
          {item("yarn", t("cat.tray.yarn", "Yarn ball"), toggleYarn, ui.yarn)}
          {item("status", t("cat.tray.status", "Status"), showStatus)}
        </div>
      )}
    </>
  );
}

export { hasBowl };
