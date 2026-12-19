// Passive listeners that record what happens in the page: pointer, keyboard, focus, drag, form events, window errors
// and console warnings. They run in the capture phase and never change or stop an event. The page's text is never
// read: keys are logged by class (see keyClass), inputs by type and length, targets by testid (see describeTarget).
import {
  baseName,
  errorClass,
  fileSummary,
  stackFrames,
  describeTarget,
  keyClass,
  levelEnabled,
  type ElementLike,
  type Level,
} from "./log-core";
import { DEBUG_LEVEL_KEY, followLevel, getLogLevel, log, onLevelChange, record } from "./log";

let started = false;

const asEl = (t: EventTarget | null): ElementLike | null => {
  const n = t as Node | null;
  if (!n) return null;
  if (n.nodeType === 1) return n as unknown as ElementLike;
  return n.parentElement ?? null;
};

const target = (e: Event): Record<string, unknown> => ({ target: describeTarget(asEl(e.target)) });

const pointerData = (e: MouseEvent): Record<string, unknown> => ({
  ...target(e),
  button: e.button,
  x: Math.round(e.clientX),
  y: Math.round(e.clientY),
  mods: `${e.ctrlKey ? "C" : ""}${e.shiftKey ? "S" : ""}${e.altKey ? "A" : ""}${e.metaKey ? "M" : ""}`,
});

/** Files named by a file input or a drop: base name, size and type only. */
const fileData = (files: FileList | null | undefined): Record<string, unknown> | undefined => {
  if (!files) return undefined;
  return {
    files: Array.from(files)
      .slice(0, 10)
      .map((f) => ({ file: fileSummary(f.name), size: f.size, type: f.type })),
    count: files.length,
  };
};

type Row = [type: string, level: Level, build: (e: Event) => Record<string, unknown>];

const rows: Row[] = [
  ["pointerdown", "debug", (e) => pointerData(e as MouseEvent)],
  ["pointerup", "trace", (e) => pointerData(e as MouseEvent)],
  ["click", "info", (e) => pointerData(e as MouseEvent)],
  ["dblclick", "info", (e) => pointerData(e as MouseEvent)],
  ["contextmenu", "info", (e) => pointerData(e as MouseEvent)],
  [
    "keydown",
    "debug",
    (e) => {
      const k = e as KeyboardEvent;
      return { ...target(e), key: keyClass(k), repeat: k.repeat || undefined };
    },
  ],
  ["focusin", "debug", (e) => target(e)],
  ["focusout", "trace", (e) => target(e)],
  ["dragstart", "debug", (e) => target(e)],
  ["dragenter", "trace", (e) => target(e)],
  ["dragend", "debug", (e) => target(e)],
  ["drop", "info", (e) => ({ ...target(e), ...fileData((e as DragEvent).dataTransfer?.files) })],
  [
    "input",
    "debug",
    (e) => {
      const i = e as InputEvent;
      const el = e.target as HTMLInputElement | null;
      const type = el?.type;
      return {
        ...target(e),
        inputType: i.inputType,
        len: i.data?.length,
        ...(type === "checkbox" || type === "radio" ? { checked: el?.checked } : {}),
      };
    },
  ],
  [
    "change",
    "info",
    (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement | null;
      const type = (el as HTMLInputElement | null)?.type;
      const d: Record<string, unknown> = { ...target(e) };
      if (type === "file") Object.assign(d, fileData((el as HTMLInputElement).files));
      else if (type === "checkbox" || type === "radio")
        d.checked = (el as HTMLInputElement).checked;
      else if (el?.tagName === "SELECT") d.selectedIndex = (el as HTMLSelectElement).selectedIndex;
      else d.len = el?.value.length;
      return d;
    },
  ],
  ["submit", "info", (e) => target(e)],
];

const lastWarn = new Map<string, number>();

/** Starts every listener of this window once. `windowKind` names the window in the first entry. */
export function startInstrumentation(windowKind: string, listen = true): void {
  if (started) return;
  started = true;
  const search = new URLSearchParams(location.search);
  log.info("window", "start", {
    kind: windowKind,
    view: search.get("view") ?? "main",
    ua: navigator.userAgent.slice(0, 120),
  });

  addEventListener("storage", (e) => {
    if (e.key === DEBUG_LEVEL_KEY) followLevel(e.newValue);
  });

  if (listen) {
    for (const [type, level, build] of rows) {
      document.addEventListener(
        type,
        (e) => {
          if (!levelEnabled(level, getLogLevel())) return; // before building the data
          record(level, `ui.${type}`, type, build(e));
        },
        { capture: true, passive: true },
      );
    }
    for (const type of ["visibilitychange", "online", "offline"] as const)
      document.addEventListener(type, () => log.info("window", type, { hidden: document.hidden }));
    addEventListener("focus", () => log.debug("window", "focus"));
    addEventListener("blur", () => log.debug("window", "blur"));
    addEventListener("pagehide", () => log.info("window", "pagehide"));
    addEventListener("resize", () =>
      log.trace("window", "resize", { w: innerWidth, h: innerHeight }),
    );
  }

  if (listen) {
    // Dialogs and menus are watched from the moment the level allows it, also when it is raised later.
    if (levelEnabled("debug", getLogLevel())) watchSurfaces();
    onLevelChange((next) => {
      if (levelEnabled("debug", next)) watchSurfaces();
    });
  }

  addEventListener("error", (e) => {
    log.error("error", "window.onerror", {
      class: errorClass(e.error),
      source: e.filename ? baseName(e.filename).split("?")[0] : undefined,
      line: e.lineno,
      col: e.colno,
      frames: stackFrames((e.error as Error | null)?.stack),
    });
  });
  addEventListener("unhandledrejection", (e) => {
    const r: unknown = e.reason;
    log.error("error", "unhandledrejection", {
      class: errorClass(r),
      frames: stackFrames(r instanceof Error ? r.stack : undefined),
    });
  });
  addEventListener("securitypolicyviolation", (e) => {
    log.error("csp", "violation", {
      directive: e.violatedDirective,
      blocked: e.blockedURI.split("?")[0],
    });
  });

  for (const name of ["error", "warn"] as const) {
    const orig = console[name].bind(console);

    console[name] = (...args: unknown[]): void => {
      orig(...args);
      try {
        // Only what the arguments are, never their text (it can carry the user's words).
        const err = args.find((a): a is Error => a instanceof Error);
        const types = args.map((a) => (a instanceof Error ? errorClass(a) : typeof a)).join(",");
        const key = `${name}:${types}`;
        const now = Date.now();
        if (now - (lastWarn.get(key) ?? 0) < 50) return;
        lastWarn.set(key, now);
        if (lastWarn.size > 200) lastWarn.clear();
        record(name, "console", `console.${name}`, {
          args: types,
          frames: stackFrames(err?.stack),
        });
      } catch {
        /* the log never throws into the page */
      }
    };
  }
}

/** The editor and the note views: never watched. */
const USER_VIEWS = ".cm-editor, .editor-host, .note-list, [data-private]";
let surfacesWatched = false;
const SURFACE = "dialog, [role=dialog], [role=alertdialog], [role=menu], [role=listbox]";

/** Dialogs and menus opening and closing, seen from the DOM (so every dialog of the app is covered, new ones too). */
function watchSurfaces(): void {
  if (surfacesWatched) return;
  surfacesWatched = true;
  const note = (what: string, el: Element): void => {
    log.info("ui.surface", what, { target: describeTarget(el) });
  };
  const open = new WeakSet<Element>();
  const added = (n: Node): void => {
    if (n.nodeType !== 1) return;
    const el = n as Element;
    if (el.closest(USER_VIEWS)) return;
    const found = el.matches(SURFACE) ? [el] : [];
    if (el.firstElementChild) found.push(...Array.from(el.querySelectorAll(SURFACE)));
    for (const s of found) {
      if (s.tagName === "DIALOG" && !s.hasAttribute("open")) continue;
      if (!open.has(s)) {
        open.add(s);
        note("opened", s);
      }
    }
  };
  const removed = (n: Node): void => {
    if (n.nodeType !== 1) return;
    const el = n as Element;
    const found = el.matches(SURFACE) ? [el] : [];
    if (el.firstElementChild) found.push(...Array.from(el.querySelectorAll(SURFACE)));
    for (const s of found) if (open.delete(s)) note("closed", s);
  };
  new MutationObserver((list) => {
    if (!levelEnabled("debug", getLogLevel())) return;
    for (const m of list) {
      const host = m.target.nodeType === 1 ? (m.target as Element) : m.target.parentElement;
      if (host?.closest(USER_VIEWS)) continue;
      if (m.type === "attributes") {
        const el = m.target as Element;
        if (el.tagName !== "DIALOG") continue;
        if (el.hasAttribute("open")) added(el);
        else if (open.delete(el)) note("closed", el);
      } else {
        m.addedNodes.forEach(added);
        m.removedNodes.forEach(removed);
      }
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["open"],
  });
}
