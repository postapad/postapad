/** Scroll hints for a menu list taller than its box: pure state rule plus the hover-scroll wiring. */

export interface ScrollHints {
  up: boolean;
  down: boolean;
}

/** Which edges have more content hidden behind them (a sub-pixel tolerance for fractional scroll positions). */
export function scrollHints(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
): ScrollHints {
  const eps = 1;
  return {
    up: scrollTop > eps,
    down: scrollHeight - clientHeight > eps && scrollTop + clientHeight < scrollHeight - eps,
  };
}

const SPEED = 420; // px per second while hovering a strip
const STEP = 72; // px per step with reduced motion
const STEP_MS = 220;

/**
 * Keeps data-more-up / data-more-down on the list in step with what is hidden, and scrolls it while the
 * pointer rests on one of its [data-scroll-strip] elements. Returns the cleanup (stops the loop and observers).
 */
export function attachMenuScroll(list: HTMLElement): () => void {
  let frame = 0;
  const s = { dir: 0 as 0 | 1 | -1 };
  const active = () => s.dir !== 0;
  let last = 0;
  let stepAt = 0;

  const update = () => {
    const h = scrollHints(list.scrollTop, list.clientHeight, list.scrollHeight);
    list.toggleAttribute("data-more-up", h.up);
    list.toggleAttribute("data-more-down", h.down);
    // The strip under the pointer disappears at the end: nothing left to scroll, so stop.
    if ((s.dir === 1 && !h.down) || (s.dir === -1 && !h.up)) stop();
  };

  const tick = (now: number) => {
    frame = 0;
    if (s.dir === 0) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      if (now - stepAt >= STEP_MS) {
        stepAt = now;
        list.scrollTop += s.dir * STEP;
      }
    } else {
      list.scrollTop += (s.dir * SPEED * (now - last)) / 1000;
    }
    last = now;
    update();
    if (frame === 0 && active()) frame = requestAnimationFrame(tick);
  };

  function stop() {
    s.dir = 0;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }

  const start = (d: 1 | -1) => {
    stop();
    s.dir = d;
    last = performance.now();
    stepAt = -Infinity;
    frame = requestAnimationFrame(tick);
  };

  const onOver = (e: PointerEvent) => {
    const strip = (e.target as Element).closest<HTMLElement>("[data-scroll-strip]");
    if (!strip || !list.contains(strip)) return;
    start(strip.dataset.scrollStrip === "up" ? -1 : 1);
  };
  const onOut = (e: PointerEvent) => {
    if ((e.target as Element).closest("[data-scroll-strip]")) stop();
  };
  // A press on a strip must neither close the menu nor take focus from the menu.
  const onDown = (e: Event) => {
    if ((e.target as Element).closest("[data-scroll-strip]")) e.preventDefault();
  };

  list.addEventListener("scroll", update, { passive: true });
  list.addEventListener("pointerover", onOver);
  list.addEventListener("pointerout", onOut);
  list.addEventListener("mousedown", onDown);
  const ro = new ResizeObserver(update);
  ro.observe(list);
  const mo = new MutationObserver(update);
  mo.observe(list, { childList: true, subtree: true });
  window.addEventListener("resize", update);
  update();

  return () => {
    stop();
    ro.disconnect();
    mo.disconnect();
    window.removeEventListener("resize", update);
    list.removeEventListener("scroll", update);
    list.removeEventListener("pointerover", onOver);
    list.removeEventListener("pointerout", onOut);
    list.removeEventListener("mousedown", onDown);
  };
}
