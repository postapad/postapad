// Content motion for the cubical style: FLIP for virtualized lists, enter motion for new things, a slide
// when the calendar changes month. Decoration only, by construction:
// - Nothing here changes data, focus or order, and nothing waits for an animation: the DOM already shows the new
//   state when these run (layout effects after the commit); they only add a short Web Animation that starts from
//   where the thing was and ends where it already is. No animationend / transitionend / finished listeners.
// - Off unless <html data-style="cubical"> and prefers-reduced-motion: no-preference (and the browser has
//   Element.animate). Classic, reduced motion and the unit tests see no motion and no extra work.
// - Only transform and opacity (plus stroke-dashoffset on a board link), never layout properties.
import { useLayoutEffect, useRef } from "preact/hooks";
import type { RefObject } from "preact";
import { POP, SOFT, springEasing } from "./spring";

let reduceQuery: MediaQueryList | null | undefined;

/** True when content motion may run now. Cheap: called on every data change of the lists that use it. */
export function contentMotion(): boolean {
  if (typeof document === "undefined" || typeof Element === "undefined") return false;
  if (document.documentElement.dataset.style !== "cubical") return false;
  if (typeof Element.prototype.animate !== "function") return false;
  if (reduceQuery === undefined)
    reduceQuery =
      typeof matchMedia === "function"
        ? matchMedia("(prefers-reduced-motion: no-preference)")
        : null;
  return reduceQuery?.matches === true;
}

let easings: { soft: string; pop: string; out: string } | null = null;

/** Spring easings as CSS `linear()` where supported, close cubic-bezier fallbacks elsewhere. */
export function ease(): { soft: string; pop: string; out: string } {
  if (easings) return easings;
  const linear =
    typeof CSS !== "undefined" && CSS.supports("animation-timing-function", "linear(0, 1)");
  easings = {
    soft: linear ? springEasing(SOFT) : "cubic-bezier(0.2, 0.9, 0.3, 1.02)",
    pop: linear ? springEasing(POP) : "cubic-bezier(0.3, 1.5, 0.6, 1)",
    out: "cubic-bezier(0.22, 1, 0.36, 1)",
  };
  return easings;
}

/** Vertical offset an element's running Web Animation currently gives it (0 when none). */
function currentShiftY(el: Element): number {
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return 0;
  try {
    return new DOMMatrixReadOnly(t).m42;
  } catch {
    return 0;
  }
}

const glides = new WeakMap<Element, Animation>();
const enters = new WeakMap<Element, Animation>();

/** A row that crosses others on its way is lifted: a raised surface and shadow above them, fading as it lands. */
interface Lift {
  background: string;
  shadow: string;
}

function liftStyle(): Lift {
  const cs = getComputedStyle(document.documentElement);
  return {
    background: cs.getPropertyValue("--surface-raised").trim() || "Canvas",
    shadow: cs.getPropertyValue("--shadow-md").trim() || "none",
  };
}

/** The row was `from` px away (positive = below) a moment ago: glide it from there into its place. */
function glide(el: HTMLElement, from: number, duration: number, lift: Lift | null): void {
  glides.get(el)?.cancel();
  if (Math.abs(from) < 0.5) return;
  const frames: Keyframe[] = lift
    ? [
        {
          transform: `translateY(${from}px)`,
          zIndex: "1",
          backgroundColor: lift.background,
          boxShadow: lift.shadow,
        },
        { offset: 0.6, zIndex: "1", backgroundColor: lift.background, boxShadow: lift.shadow },
        { transform: "translateY(0)", zIndex: "1" }, // background and shadow fade back to the row's own
      ]
    : [{ transform: `translateY(${from}px)` }, { transform: "translateY(0)" }];
  glides.set(el, el.animate(frames, { duration, easing: ease().soft }));
}

/** Fade and lift a new row or item into place; `delay` staggers a group of them. */
export function enterRow(el: Element, delay = 0, rise = -6): void {
  enters.get(el)?.cancel();
  enters.set(
    el,
    el.animate(
      [
        { opacity: 0, transform: `translateY(${rise}px) scale(0.985)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: 320, delay, easing: ease().soft, fill: "backwards" },
    ),
  );
}

interface RowState {
  items: readonly unknown[];
  index: Map<string, number>;
  rowHeight: number;
  scope: string;
}

/** Rows rendered by a virtualized list: absolutely positioned children whose inline `top` is index * rowHeight. */
function renderedRows(list: HTMLElement, rowHeight: number): { el: HTMLElement; index: number }[] {
  const out: { el: HTMLElement; index: number }[] = [];
  for (const child of Array.from(list.children)) {
    if (!(child instanceof HTMLElement)) continue;
    const top = parseFloat(child.style.top);
    if (!Number.isFinite(top)) continue;
    out.push({ el: child, index: Math.round(top / rowHeight) });
  }
  return out;
}

/** Rows that may stagger in at once; more new rows than this (an import, a big filter) just appear. */
const MAX_ENTERING = 12;

/**
 * FLIP for a virtualized list whose rows sit at `index * rowHeight` (notes/Sidebar.tsx, sidebar/GroupList.tsx).
 * When the items change, rows that moved glide from their old place to the new one (sort order, pin, a new note,
 * a note leaving, a group opening or closing) and rows for new items fade in. A change of `scope` (view, search,
 * filter) or of the row height means "another list", not an edit: those renders just appear. Renders with the
 * same items (scrolling, focus) cost one comparison.
 */
export function useListMotion<T>(
  listRef: RefObject<HTMLElement>,
  items: readonly T[],
  idOf: (item: T) => string,
  rowHeight: number,
  scope: string,
): void {
  const state = useRef<RowState | null>(null);
  useLayoutEffect(() => {
    const before = state.current;
    const list = listRef.current;
    if (before?.items === items && before.rowHeight === rowHeight && before.scope === scope) {
      // The jump of a replaced list is drawn; later moves of the selection pill glide again.
      if (list?.hasAttribute("data-motion-snap")) list.removeAttribute("data-motion-snap");
      return;
    }
    if (!contentMotion()) {
      state.current = null;
      return;
    }
    const index = new Map<string, number>();
    items.forEach((item, i) => index.set(idOf(item), i));
    state.current = { items, index, rowHeight, scope };
    if (!list) return;
    // Another list, not an edit of this one: no motion, and a selection pill (if any) jumps instead of gliding.
    // The style is flushed now, so a re-render in the same frame (which clears the flag) cannot turn the jump
    // back into a glide.
    const replaced = before?.scope !== scope || before.rowHeight !== rowHeight;
    if (replaced) {
      list.setAttribute("data-motion-snap", "");
      getComputedStyle(list, "::before").getPropertyValue("transform"); // flush: the jump is computed now
      return;
    }
    if (list.hasAttribute("data-motion-snap")) list.removeAttribute("data-motion-snap");
    if (before.index.size === 0 || items.length === 0) return;

    const moves: { el: HTMLElement; dy: number }[] = [];
    const fresh: { el: HTMLElement; index: number }[] = [];
    for (const { el, index: i } of renderedRows(list, rowHeight)) {
      const item = items[i];
      if (item === undefined) continue;
      const was = before.index.get(idOf(item));
      if (was === undefined) fresh.push({ el, index: i });
      else if (was !== i) moves.push({ el, dy: (was - i) * rowHeight });
    }
    if (moves.length === 0 && fresh.length === 0) return;
    // Measure everything first (a row still gliding continues from where it is now), then start the animations.
    const reach = Math.max(rowHeight * 4, list.parentElement?.clientHeight ?? 0);
    const starts = moves.map(({ el, dy }) => {
      const from = glides.get(el)?.playState === "running" ? dy + currentShiftY(el) : dy;
      return Math.max(-reach, Math.min(reach, from));
    });
    // Rows going against the main direction cross the others (a pinned note rising past three that step down):
    // those are lifted. Rows that all move one way (a group opening) are not.
    const up = moves.filter((m) => m.dy > 0).length;
    const down = moves.length - up;
    const crossing = (dy: number) => up > 0 && down > 0 && (dy > 0 ? up <= down : down < up);
    const lift = moves.some((m) => crossing(m.dy)) ? liftStyle() : null;
    moves.forEach(({ el, dy }, k) => glide(el, starts[k]!, 380, crossing(dy) ? lift : null));
    if (fresh.length <= MAX_ENTERING) {
      // New rows come in once the rows around them have started making room.
      const after = moves.length > 0 ? 70 : 0;
      fresh.sort((a, b) => a.index - b.index);
      fresh.forEach(({ el }, k) => enterRow(el, after + k * 22));
    }
  });
}

/**
 * Items of a side panel fade in one after another when the panel opens or starts showing another note (`key`),
 * once their content is there. Other renders (typing in the note updates the outline) never replay it.
 */
export function useStaggerIn(rootRef: RefObject<HTMLElement>, selector: string, key: string): void {
  const doneFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) {
      doneFor.current = null; // closed: the next opening staggers again
      return;
    }
    if (doneFor.current === key) return;
    const items = Array.from(root.querySelectorAll(selector));
    if (items.length === 0) return;
    doneFor.current = key;
    if (!contentMotion()) return;
    items.slice(0, MAX_ENTERING).forEach((el, k) => enterRow(el, 30 + k * 26, 4));
  });
}

/**
 * New things on a board (stickers, links, group frames) arrive with a short enter motion: all of them when the
 * board first shows its content or another board is opened, then only the ones that were not there before.
 * The effect runs only when `deps` change (what is shown on the board), not on every drag frame.
 */
export function useBoardEnter(
  planeRef: RefObject<HTMLElement>,
  deps: readonly unknown[],
  idOf: (el: Element) => string | null,
): void {
  const seen = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    const plane = planeRef.current;
    const motion = contentMotion();
    const now = new Set<string>();
    const fresh: Element[] = [];
    if (plane) {
      for (const el of Array.from(
        plane.querySelectorAll(".board-card, .board-edge, .board-group"),
      )) {
        const id = idOf(el);
        if (id === null) continue;
        now.add(id);
        if (motion && !seen.current?.has(id)) fresh.push(el);
      }
    }
    const first = !seen.current || seen.current.size === 0;
    seen.current = now;
    if (!motion || fresh.length === 0) return;
    const e = ease();
    let card = 0;
    for (const el of fresh) {
      if (el.classList.contains("board-card")) {
        const delay = first ? Math.min(card++ * 24, 360) : 0;
        el.animate(
          [
            { opacity: 0, transform: "translateY(6px) scale(0.94)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 420, delay, easing: e.soft, fill: "backwards" },
        );
      } else if (el.classList.contains("board-group")) {
        el.animate(
          [
            { opacity: 0, transform: "scale(0.97)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 360, delay: first ? 120 : 0, easing: e.out, fill: "backwards" },
        );
      } else {
        // A link draws itself from its source to its target.
        const line = el.querySelector<SVGLineElement>(".board-edge-line");
        if (!line) continue;
        const len = Math.hypot(
          line.x2.baseVal.value - line.x1.baseVal.value,
          line.y2.baseVal.value - line.y1.baseVal.value,
        );
        if (len < 1) continue;
        const delay = first ? 220 : 60;
        // The arrowhead (a marker) cannot be dashed: the link fades in as its line starts to draw.
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, delay, fill: "backwards" });
        line.animate(
          [
            { strokeDasharray: `${len}`, strokeDashoffset: `${len}` },
            { strokeDasharray: `${len}`, strokeDashoffset: "0" },
          ],
          { duration: 520, delay, easing: e.out, fill: "backwards" },
        );
      }
    }
  }, deps);
}

/**
 * Stickers, links and group frames that leave the board (another board was opened) fade out while the next
 * board's arrive. Call it synchronously when the switch is known and before the board re-renders: the plane still
 * shows the old board. `stays(el)` is true for an item the next board shows too (it stays where it is).
 * The leaving items are copied into `layer` (an empty, inert box over the plane that the UI never renders into):
 * plain copies without ids, test ids or focus stops, so nothing can find, focus or click them. A copy is
 * removed when its motion ends or is cancelled, and every copy is dropped when the next switch starts.
 */
export function boardExit(
  plane: HTMLElement,
  layer: HTMLElement,
  stays: (el: Element) => boolean,
): void {
  layer.replaceChildren();
  if (!contentMotion()) return;
  layer.inert = true;
  const e = ease();
  const out = (copy: Element, frames: Keyframe[], duration: number, delay: number) => {
    layer.append(copy);
    const a = copy.animate(frames, { duration, delay, easing: e.out, fill: "both" });
    const drop = () => {
      copy.remove();
    };
    a.onfinish = drop;
    a.oncancel = drop;
  };
  const strip = (copy: Element) => {
    for (const el of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
      el.removeAttribute("id");
      el.removeAttribute("data-testid");
      el.removeAttribute("tabindex");
      el.removeAttribute("tabIndex"); // attribute names on SVG elements are case-sensitive
      el.removeAttribute("role");
      el.removeAttribute("contenteditable");
    }
    // Embedded frames and media would load again in a copy: they are left out.
    for (const el of Array.from(copy.querySelectorAll("iframe, video, audio, object, embed")))
      el.remove();
  };

  let card = 0;
  for (const el of Array.from(plane.querySelectorAll(".board-card, .board-group"))) {
    if (stays(el)) continue;
    const copy = el.cloneNode(true) as HTMLElement;
    strip(copy);
    copy.removeAttribute("data-selected");
    if (el.classList.contains("board-card")) {
      out(
        copy,
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: "translateY(-6px) scale(0.94)" },
        ],
        220,
        Math.min(card++ * 12, 120),
      );
    } else {
      out(
        copy,
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: "scale(0.97)" },
        ],
        200,
        0,
      );
    }
  }
  // Links: one copy of the link layer that holds only the leaving links (its arrowhead marker is the live one).
  const svg = plane.querySelector("svg.board-edges");
  if (svg) {
    const leaving = Array.from(svg.querySelectorAll(".board-edge")).filter((el) => !stays(el));
    if (leaving.length > 0) {
      const copy = svg.cloneNode(false) as SVGSVGElement;
      for (const el of leaving) copy.append(el.cloneNode(true));
      strip(copy);
      copy.setAttribute("aria-hidden", "true");
      out(copy, [{ opacity: 1 }, { opacity: 0 }], 180, 0);
    }
  }
}

/**
 * The element slides in from the side the content came from when `value` changes (the calendar's month or
 * week): `order(prev, next)` > 0 means "forward" (the new content comes in from the right).
 */
export function useSlideOnChange<T>(
  ref: RefObject<HTMLElement>,
  value: T,
  order: (prev: T, next: T) => number,
): void {
  const last = useRef(value);
  useLayoutEffect(() => {
    const prev = last.current;
    last.current = value;
    if (prev === value) return;
    const el = ref.current;
    if (!el || !contentMotion()) return;
    const dir = Math.sign(order(prev, value));
    if (dir === 0) return;
    el.animate(
      [
        { opacity: 0.25, transform: `translateX(${dir * 28}px)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: 360, easing: ease().soft },
    );
  }, [value]);
}

/**
 * A short ease between two zoom levels of a plane scaled with `transform: scale()` around its top-left corner.
 * The new zoom and scroll position are already in place; the animation starts from what was on screen before:
 * the old scale, shifted by the scroll change. Step zooms only (buttons, keyboard): wheel and pinch stay direct.
 */
export function easeZoom(
  plane: HTMLElement,
  from: number,
  to: number,
  scrollShift: { x: number; y: number },
): void {
  if (!contentMotion()) return;
  plane.animate(
    [
      { transform: `translate(${scrollShift.x}px, ${scrollShift.y}px) scale(${from})` },
      { transform: `translate(0px, 0px) scale(${to})` },
    ],
    { duration: 300, easing: ease().out },
  );
}

/**
 * Keeps CSS variables on a list for a selection pill that slides between rows (`--motion-sel-top`,
 * `--motion-sel-h`, `data-motion-sel`): the outline marks its current heading this way. Measured after each
 * render; written only when changed.
 */
export function useSlidingMarker(listRef: RefObject<HTMLElement>, selector: string): void {
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const item = contentMotion() ? list.querySelector<HTMLElement>(selector) : null;
    if (!item) {
      if (list.hasAttribute("data-motion-sel")) list.removeAttribute("data-motion-sel");
      return;
    }
    // Offsets, not client rects: an item still easing in (a transform) must not shift the marker for good. The
    // list is the items' offset parent (position: relative in cubical-motion-content.css).
    let top = item.offsetTop;
    let left = item.offsetLeft;
    for (
      let p = item.offsetParent;
      p && p !== list && p instanceof HTMLElement;
      p = p.offsetParent
    ) {
      top += p.offsetTop;
      left += p.offsetLeft;
    }
    const set = (name: string, v: number) => {
      const s = `${v}px`;
      if (list.style.getPropertyValue(name) !== s) list.style.setProperty(name, s);
    };
    set("--motion-sel-top", top);
    set("--motion-sel-left", left);
    set("--motion-sel-w", item.offsetWidth);
    set("--motion-sel-h", item.offsetHeight);
    if (!list.hasAttribute("data-motion-sel")) list.setAttribute("data-motion-sel", "");
  });
}
