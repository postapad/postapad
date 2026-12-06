// Cubical motion helper: one highlight element that glides between menubar titles and between palette results.
// Purely visual: it only mirrors what the DOM already says (hover, aria-expanded, aria-selected), never decides
// anything and never waits for animation events. It does nothing outside the cubical style or when the user asks
// for reduced motion (the CSS hides the element in those cases too).

const wantsMotion = (): boolean =>
  document.documentElement.dataset.style === "cubical" &&
  !matchMedia("(prefers-reduced-motion: reduce)").matches;

function ensure(parent: Element, tag: "span" | "li", cls: string): HTMLElement {
  let el = parent.querySelector<HTMLElement>(`:scope > .${cls}`);
  if (!el) {
    el = document.createElement(tag);
    el.className = cls;
    el.setAttribute("aria-hidden", "true");
    if (tag === "li") el.setAttribute("role", "presentation");
    el.dataset.on = "false";
    parent.append(el);
  }
  return el;
}

function put(el: HTMLElement, parent: Element, target: Element): void {
  const pr = parent.getBoundingClientRect();
  const tr = target.getBoundingClientRect();
  const wasOn = el.dataset.on === "true";
  if (!wasOn) el.dataset.ready = "false"; // first placement jumps; later ones glide
  el.style.setProperty("--g-x", `${tr.left - pr.left + parent.scrollLeft}px`);
  el.style.setProperty("--g-y", `${tr.top - pr.top + parent.scrollTop}px`);
  el.style.setProperty("--g-w", `${tr.width}px`);
  el.style.setProperty("--g-h", `${tr.height}px`);
  el.dataset.on = "true";
  if (!wasOn) requestAnimationFrame(() => (el.dataset.ready = "true"));
}

function off(el: HTMLElement | null): void {
  if (el) el.dataset.on = "false";
}

export function installGlide(): void {
  let hover: Element | null = null;
  let frame = 0;
  const settleMenubar = (): void => {
    frame = 0;
    const bar = document.querySelector(".menubar");
    if (!bar || !wantsMotion()) return;
    const pill = ensure(bar, "span", "glide-pill");
    const target =
      hover ??
      bar.querySelector('.menu-top[aria-expanded="true"]') ??
      bar.querySelector(".menu-top:focus-visible");
    if (target) put(pill, bar, target);
    else off(pill);
  };
  const schedule = (): void => {
    if (!frame) frame = requestAnimationFrame(settleMenubar);
  };
  const inBar = (e: Event): Element | null =>
    e.target instanceof Element && e.target.closest(".menubar") ? e.target : null;

  document.addEventListener("pointerover", (e) => {
    if (!wantsMotion() || !inBar(e)) return;
    hover = (e.target as Element).closest(".menu-top");
    if (hover) schedule();
  });
  document.addEventListener("pointerout", (e) => {
    const to = e.relatedTarget;
    if (hover && !(to instanceof Element && to.closest(".menu-top"))) {
      hover = null;
      schedule();
    }
  });
  for (const type of ["focusin", "focusout", "click", "keydown"] as const)
    document.addEventListener(type, (e) => {
      if (wantsMotion() && (inBar(e) || document.querySelector('.menu-top[aria-expanded="true"]')))
        schedule();
    });

  let pframe = 0;
  const settlePalette = (): void => {
    pframe = 0;
    const list = document.querySelector<HTMLElement>(".palette-list");
    if (!list || !wantsMotion()) return;
    const hl = ensure(list, "li", "glide-hl");
    const sel = list.querySelector('.palette-item[aria-selected="true"]');
    if (sel) put(hl, list, sel);
    else off(hl);
  };
  const schedulePalette = (e: Event): void => {
    if (!(e.target instanceof Element) || !e.target.closest(".palette") || pframe) return;
    pframe = requestAnimationFrame(() => requestAnimationFrame(settlePalette));
  };
  for (const type of ["focusin", "input", "keydown", "mousemove"] as const)
    document.addEventListener(type, schedulePalette, true);
}
