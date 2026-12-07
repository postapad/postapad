// The sticky board: notes the user put on it as stickers on a free canvas (desktop only). A sticker shows the note's
// colour and shape, its title and as much of the note as fits (rendered as text nodes, never innerHTML). Drag with
// the pointer or move with the arrow keys (Shift = bigger steps); Alt+arrows or the corner handle resize it.
// Select with a click (Shift/Ctrl/Cmd adds) or a rubber band, group the selection, and a group moves together.
// Enter, F2, a double-click or the Edit button turns a sticker's body into an editor for its note (StickerEditor);
// Ctrl/Cmd+Enter or the Open button opens the note in the editor, which offers the way back. Dragging from a sticker's connector
// handle to another sticker links the two notes: the link is written into the source note, and the lines on the
// board are derived from the links the notes hold (edges.ts). Everything about places is per device.
import { StorageError } from "@postapad/core";
import { isImeProcessKey } from "../ime-key";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import {
  NOTE_COLORS,
  NOTE_SHAPES,
  findNoteLinks,
  parseNoteLinkInside,
  splitNoteSource,
  type NoteLink,
} from "@postapad/core";
import { openOutside } from "../editor/open-link";
import { resolveLink } from "../notes";
import { postWindows } from "../windows/channel";
import { isOpenInWindow } from "../windows/registry";
import { t, useLang } from "../i18n";
import { noteColorVars, noteShapeVar } from "../styles/note-presets";
import { styleLabel } from "../note-style/names";
import {
  allEntries,
  canWrite,
  closeNote,
  flushPending,
  getEntry,
  getText,
  openNote,
  selectedId,
  setNoteStyle,
  subscribeNotes,
} from "../notes/store";
import { getBindingStatus } from "../editor/binding";
import { showToast } from "../shell/toast";
import { FormDialog, NameField } from "../sidebar/dialogs";
import { DateIcon, Icon } from "../icons/Icon";
import { useNotes } from "../notes/useNotes";
import { NOTE_MIME, hasNoteDrag } from "../sidebar/note-drag";
import { useBoardAvailable } from "./device";
import { boardEntries } from "./entries";
import { EmbedPreview } from "./EmbedPreview";
import { getLabelDefs } from "../labels/store";
import { previewBlocks, type Block, type Run } from "./excerpt";
import { borderToward, deriveEdges, edgeSegment, type Edge, type LinkedNote } from "./edges";
import {
  applyDisconnect,
  connectNotes,
  planDisconnect,
  resolveEdgeTarget,
  type DisconnectPlan,
} from "./edge-actions";
import { StickerEditor } from "./StickerEditor";
import { colorName, shapeName } from "../note-style/names";
import { formatShortcut } from "../commands/keymap";
import { isMac } from "../commands/platform";
import { GROUP_SHORTCUT, UNGROUP_SHORTCUT } from "./commands";
import { expandSelection, groupOf } from "./groups";
import {
  DRAG_THRESHOLD,
  GAP,
  clampDelta,
  clampSize,
  keyMove,
  keyResize,
  presetSize,
  sizeOf,
  SIZE_PRESETS,
  type SizePreset,
  type Area,
  type Positions,
} from "./layout";
import {
  boardView,
  getConnectFrom,
  getSelection,
  groupSelection,
  isBoardVisible,
  openedFromBoard,
  positionStore,
  removeFromBoard,
  resetZoom,
  setBoardView,
  setBoardWidth,
  setSelection,
  setZoom,
  startConnect,
  stepZoom,
  subscribeBoard,
  ungroupSelection,
  ZOOMS,
} from "./store";
import "./board.css";
import { boardExit, contentMotion, easeZoom, useBoardEnter } from "../motion-content/motion";

/** Identity of a sticker, link or group frame on the board, for the enter motion. */
const boardItemId = (el: Element): string => {
  if (el.classList.contains("board-card")) return `c ${el.getAttribute("data-id") ?? ""}`;
  if (el.classList.contains("board-group")) return `g ${el.getAttribute("data-group") ?? ""}`;
  return `e ${el.getAttribute("data-source") ?? ""} ${el.getAttribute("data-target") ?? ""}`;
};

/** Failed preview reads per note, so a note that stays unreadable is retried a few times, not forever. */
const previewFails = new Map<string, number>();
// How long a still press on an edge opens its menu, and how far it may drift before it counts as a move.
const EDGE_HOLD_MS = 500;
const EDGE_HOLD_SLOP = 10;
const PREVIEW_RETRY_MS = 1500;
const PREVIEW_MAX_RETRIES = 5;

const previews = new Map<
  string,
  { rev: string; title: string; blocks: Block[]; body: string; links: readonly NoteLink[] }
>();

/** The title an id link without text of its own shows in a preview. */
const noteTitleOf = (id: string): string | null => {
  const e = getEntry(id);
  return e && !e.untitled ? e.title : null;
};

function useTick(subscribe: (fn: () => void) => () => void): void {
  const [, set] = useState(0);
  useEffect(() => {
    const off = subscribe(() => set((n) => n + 1));
    set((n) => n + 1); // a change between the first render and this subscription
    return off;
  }, []);
}

const uiScale = (): number =>
  parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;

interface Drag {
  id: string;
  ids: string[];
  pointer: number;
  sx: number;
  sy: number;
  scale: number;
  moved: boolean;
  dx: number;
  dy: number;
}
interface Resize {
  id: string;
  pointer: number;
  sx: number;
  sy: number;
  scale: number;
  w0: number;
  h0: number;
  w: number;
  h: number;
}
interface Band {
  pointer: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  additive: boolean;
  base: ReadonlySet<string>;
  moved: boolean;
}
interface Linking {
  /** The sticker the drag started from, the pointer on the board and the sticker under it. */
  id: string;
  pointer: number;
  x: number;
  y: number;
  target: string | null;
}
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const RUN_CLASS: [keyof Run, string][] = [
  ["bold", "r-b"],
  ["italic", "r-i"],
  ["strike", "r-s"],
  ["code", "r-c"],
  ["link", "r-l"],
];

type LinkRun = (r: Run) => void;

/** A date mark (`📅 2026-12-08`, time optional) or a bare ISO date: drawn as one unbreakable piece with the calendar icon. */
const DATE_MARK =
  /(?:📅\s*)?(?<![\d-])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?(?![\d-])|📅/gu;

/** Text with dates as an icon + unbreakable date, and each `[name]` of a defined label as a small coloured chip. */
function withLabelChips(text: string): ComponentChildren {
  if (!text.includes("📅") && !/\d{4}-\d{2}-\d{2}/.test(text)) return withLabels(text);
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(DATE_MARK)) {
    if (m.index > last) out.push(withLabels(text.slice(last, m.index)));
    const shown = m[0].replace(/^📅\s*/u, "");
    out.push(
      <span key={m.index} class="r-date" data-testid="board-date">
        {m[0].startsWith("📅") && <DateIcon />}
        {shown}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(withLabels(text.slice(last)));
  return out;
}

/** Text with each `[name]` of a defined label drawn as a small coloured chip (the brackets are dropped). */
function withLabels(text: string): ComponentChildren {
  if (!text.includes("[")) return text;
  const defs = getLabelDefs();
  if (defs.length === 0) return text;
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[([^[\]\n]+)\]/g)) {
    const def = defs.find((d) => d.name === m[1]);
    if (!def) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <span key={m.index} class="r-lbl" data-color={def.color} data-testid="board-label">
        {def.name}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last === 0) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Runs({ runs, onLink }: { runs: Run[]; onLink: LinkRun }) {
  return (
    <>
      {runs.map((r, i) => {
        const cls = RUN_CLASS.filter(([k]) => r[k])
          .map(([, c]) => c)
          .concat(r.link === "note" ? ["r-ln"] : [])
          .join(" ");
        if (r.link && r.href)
          return (
            <span
              key={i}
              class={`${cls} r-link`}
              role="link"
              tabIndex={0}
              data-testid="board-link"
              data-href={r.href}
              title={r.link === "url" ? r.href : undefined}
              onClick={(e) => {
                e.stopPropagation();
                onLink(r);
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                e.stopPropagation();
                onLink(r);
              }}
            >
              {r.text}
            </span>
          );
        if (r.code)
          return cls ? (
            <span key={i} class={cls}>
              {r.text}
            </span>
          ) : (
            r.text
          );
        const parts = withLabelChips(r.text);
        return cls ? (
          <span key={i} class={cls}>
            {parts}
          </span>
        ) : (
          parts
        );
      })}
    </>
  );
}

function Preview({ blocks, onLink }: { blocks: Block[]; onLink: LinkRun }): ComponentChildren {
  return blocks.map((b, i) =>
    b.kind === "embed" && b.embed ? (
      <EmbedPreview key={i} source={b.embed} caption={b.runs[0]?.text ?? ""} />
    ) : b.kind === "table" && b.rows ? (
      <table key={i} class="pv-table" data-testid="board-table">
        <thead>
          <tr>
            {b.rows[0]!.map((c, k) => (
              <th key={k} style={{ textAlign: b.align?.[k] ?? undefined }}>
                <Runs runs={c} onLink={onLink} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {b.rows.slice(1).map((r, ri) => (
            <tr key={ri}>
              {r.map((c, k) => (
                <td key={k} style={{ textAlign: b.align?.[k] ?? undefined }}>
                  <Runs runs={c} onLink={onLink} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <div
        key={i}
        class={`pv pv-${b.kind}`}
        data-level={b.kind === "heading" ? String(b.level) : undefined}
        data-quote={b.quote ? String(Math.min(b.quote, 3)) : undefined}
        style={
          b.kind === "item" || b.kind === "task"
            ? { paddingLeft: `${b.level * 12 + (b.quote ? 10 : 0)}px` }
            : undefined
        }
      >
        {b.kind === "item" && <span class="pv-mark">{b.marker}</span>}
        {b.kind === "task" && <span class="pv-mark">{b.checked ? "☑" : "☐"}</span>}
        <span class="pv-text" data-done={b.kind === "task" && b.checked ? "" : undefined}>
          <Runs runs={b.runs} onLink={onLink} />
        </span>
      </div>
    ),
  );
}

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

export function BoardPane() {
  useLang();
  useTick(subscribeBoard);
  const available = useBoardAvailable();
  const shown = isBoardVisible() && available;
  const state = useNotes();
  const store = positionStore();
  useTick((fn) => store.subscribe(fn));
  const [, bumpText] = useState(0);
  const [retryTick, bumpRetry] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const helpRef = useRef<HTMLSpanElement>(null);
  const [area, setArea] = useState<Area | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [resize, setResize] = useState<Resize | null>(null);
  const [band, setBand] = useState<Band | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [linking, setLinking] = useState<Linking | null>(null);
  const [edgeSel, setEdgeSel] = useState<string | null>(null);
  const [edgeMenu, setEdgeMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [confirm, setConfirm] = useState<DisconnectPlan | null>(null);
  const [cardMenu, setCardMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const cardMenuEl = useRef<HTMLDivElement>(null);
  const refocusCard = useRef<string | null>(null);
  const [nameDlg, setNameDlg] = useState<{ mode: "new" | "rename"; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [connectTo, setConnectTo] = useState("");
  const zoomAnchor = useRef<{ cx: number; cy: number; bx: number; by: number } | null>(null);
  const linkRef = useRef<Linking | null>(null);
  const edgeMenuEl = useRef<HTMLDivElement>(null);
  const paneEl = useRef<HTMLElement>(null);
  /** Window coordinates as left/top inside the pane: the menus are absolute in the pane, so a transform on the pane
   *  (the Cubical rise) moves them with it instead of re-basing a fixed position onto the pane. */
  const inPane = (x: number, y: number) => {
    const r = paneEl.current?.getBoundingClientRect();
    return { left: `${x - (r?.left ?? 0)}px`, top: `${y - (r?.top ?? 0)}px` };
  };
  // A press held still on an edge opens its menu (touch has no right click). Cleared when the press ends or moves.
  const edgeHold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const resizeRef = useRef<Resize | null>(null);
  const bandRef = useRef<Band | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLDivElement>(null);
  const exitLayer = useRef<HTMLDivElement>(null);
  const restored = useRef(false);

  const stored: Positions = store.get();
  const groups = store.groups();
  const cards = state.ready ? boardEntries(allEntries(), stored) : [];
  const key = cards.map((c) => `${c.id}:${c.rev}:${c.title}`).join("\n");
  const view = boardView();
  const zoom = view.zoom;

  // Entries of notes that are gone are forgotten once the full list is known; nothing else is touched.
  useEffect(() => {
    if (state.ready) store.prune(new Set(allEntries().map((e) => e.id)));
  }, [state.ready, state.revision]);

  useEffect(() => {
    if (!shown) return;
    let alive = true;
    const retryTimers: ReturnType<typeof setTimeout>[] = [];
    for (const c of cards) {
      const have = previews.get(c.id);
      if (have?.rev === c.rev && have.title === c.title) continue;
      void getText(c.id).then(
        (r) => {
          const body = splitNoteSource(r.text).body;
          previews.set(c.id, {
            rev: r.rev,
            title: c.title,
            blocks: previewBlocks(body, c.title, noteTitleOf),
            body,
            links: findNoteLinks(body),
          });
          previewFails.delete(c.id);
          if (alive) bumpText((n) => n + 1);
        },
        (err: unknown) => {
          // Gone meanwhile: the list follows the store. Any other failure (for example a busy storage
          // engine) keeps the card without a preview for now and reads it again soon.
          if (err instanceof StorageError && err.code === "not-found") return;
          const n = (previewFails.get(c.id) ?? 0) + 1;
          previewFails.set(c.id, n);
          if (n <= PREVIEW_MAX_RETRIES)
            retryTimers.push(
              setTimeout(() => alive && bumpRetry((x) => x + 1), PREVIEW_RETRY_MS * n),
            );
        },
      );
    }
    return () => {
      alive = false;
      retryTimers.forEach(clearTimeout);
    };
  }, [shown, key, retryTick]);

  useEffect(() => {
    const el = canvas.current;
    if (!shown || !el) return;
    const measure = () => {
      setArea({ width: el.clientWidth, height: el.clientHeight });
      setBoardWidth(el.clientWidth / boardView().zoom);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown]);

  // Back from a note: the board shows again where it was left (scroll and zoom).
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!shown || !el) {
      restored.current = false;
      return;
    }
    if (restored.current || area === null) return;
    restored.current = true;
    el.scrollLeft = view.left;
    el.scrollTop = view.top;
  });

  // The board hides (a note was opened, the board was switched off): the sticker editor ends and writes its text.
  useEffect(() => {
    if (!shown) {
      setEditing(null);
      setEdgeSel(null);
      setEdgeMenu(null);
    }
  }, [shown]);
  // The main editor takes the note a sticker is editing (opened from the list or a link): one writer per note,
  // so the sticker editor ends. The notes store has already asked it to write its text.
  useEffect(() => {
    if (editing === null) return;
    return subscribeNotes(() => {
      if (selectedId() === editing) setEditing(null);
    });
  }, [editing]);
  const endEdgeHold = () => {
    if (edgeHold.current) window.clearTimeout(edgeHold.current.timer);
    edgeHold.current = null;
  };
  useEffect(() => endEdgeHold, []);
  /** Opens the edge menu beside the point where the edge was pressed, kept inside the window. */
  const openEdgeMenu = (id: string, x: number, y: number) => {
    endEdgeHold();
    setEdgeSel(id);
    setEdgeMenu({
      id,
      x: Math.max(8, Math.min(x + 12, window.innerWidth - 220)),
      y: Math.max(8, Math.min(y + 12, window.innerHeight - 56)),
    });
  };
  // The edge menu closes on a click elsewhere or Escape.
  useEffect(() => {
    if (!edgeMenu) return;
    edgeMenuEl.current?.querySelector<HTMLElement>("button")?.focus();
    const away = (e: Event) => {
      if (!edgeMenuEl.current?.contains(e.target as Node)) setEdgeMenu(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEdgeMenu(null);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [edgeMenu]);

  // The sticker menu closes on a click elsewhere or Escape; focus goes to its first item.
  // Only when it opens: the ContextMenu key also fires a contextmenu event that re-places an open menu, and that
  // must not pull focus back to the first item.
  const cardMenuOpen = cardMenu !== null;
  useEffect(() => {
    if (cardMenuOpen) cardMenuEl.current?.querySelector<HTMLElement>("button")?.focus();
  }, [cardMenuOpen]);
  useEffect(() => {
    if (!cardMenu) return;
    const away = (e: Event) => {
      if (!cardMenuEl.current?.contains(e.target as Node)) setCardMenu(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || isImeProcessKey(e)) return;
      if (e.key === "Escape") {
        // Focus goes back to the sticker the menu was opened on, once the menu is gone.
        refocusCard.current = cardMenu.id;
        setCardMenu(null);
        return;
      }
      const items = [
        ...(cardMenuEl.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
      ];
      if (items.length === 0) return;
      const at = items.indexOf(document.activeElement as HTMLElement);
      let to: number;
      if (e.key === "ArrowDown") to = at < 0 ? 0 : (at + 1) % items.length;
      else if (e.key === "ArrowUp") to = at <= 0 ? items.length - 1 : at - 1;
      else if (e.key === "Home") to = 0;
      else if (e.key === "End") to = items.length - 1;
      else return;
      e.preventDefault();
      items[to]!.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [cardMenu]);
  useEffect(() => {
    const id = refocusCard.current;
    if (cardMenu !== null || id === null) return;
    refocusCard.current = null;
    canvas.current?.querySelector<HTMLElement>(`.board-card[data-id="${id}"]`)?.focus();
  }, [cardMenu]);
  // Switching the board ends editing and drops the selection and menus.
  const activeBoardId = store.activeId();
  useEffect(() => {
    setEditing(null);
    setEdgeSel(null);
    setEdgeMenu(null);
    setCardMenu(null);
    setSelection([]);
  }, [activeBoardId]);

  // A sticker whose text does not fit fades out at its bottom edge.
  useLayoutEffect(() => {
    for (const el of canvas.current?.querySelectorAll<HTMLElement>(".board-card-body") ?? [])
      el.toggleAttribute("data-clipped", el.scrollHeight > el.clientHeight + 1);
  });

  // Ctrl+wheel (and a trackpad pinch, which arrives as Ctrl+wheel) zooms around the pointer.
  useEffect(() => {
    const el = canvas.current;
    if (!shown || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const pl = plane.current;
      if (!pl) return;
      const prev = zoomAnchor.current;
      if (prev) {
        prev.cx = e.clientX;
        prev.cy = e.clientY;
      } else {
        const r = pl.getBoundingClientRect();
        const s = uiScale() * boardView().zoom;
        zoomAnchor.current = {
          cx: e.clientX,
          cy: e.clientY,
          bx: (e.clientX - r.left) / s,
          by: (e.clientY - r.top) / s,
        };
      }
      const dy = Math.max(-100, Math.min(100, e.deltaY * (e.deltaMode === 1 ? 16 : 1)));
      setZoom(boardView().zoom * Math.exp(-dy * 0.0015));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [shown]);
  // After the zoom is drawn, the board point under the pointer is put back under it.
  useLayoutEffect(() => {
    const a = zoomAnchor.current;
    const el = canvas.current;
    const pl = plane.current;
    if (!a || !el || !pl) return;
    zoomAnchor.current = null;
    const r = pl.getBoundingClientRect();
    const s = uiScale() * boardView().zoom;
    el.scrollLeft += r.left + a.bx * s - a.cx;
    el.scrollTop += r.top + a.by * s - a.cy;
  });

  // ---- cubical motion (decoration only; see motion-content/motion.ts) ----
  // Stickers, links and group frames arrive with an enter motion (all of them when a board opens).
  useBoardEnter(plane, [shown, activeBoardId, key, groups], boardItemId);
  // Those that leave when another board opens fade out. The store tells its listeners at once, before the board
  // re-renders, so the plane still shows the board being left; what the next board also has stays in place.
  useEffect(() => {
    let last = store.activeId();
    return store.subscribe(() => {
      const now = store.activeId();
      if (now === last) return;
      last = now;
      const pl = plane.current;
      const layer = exitLayer.current;
      if (!pl || !layer) return;
      const next = store.get();
      const nextGroups = store.groups();
      boardExit(pl, layer, (el) => {
        if (el.classList.contains("board-card")) return (el.getAttribute("data-id") ?? "") in next;
        if (el.classList.contains("board-group"))
          return (el.getAttribute("data-group") ?? "") in nextGroups;
        return (
          (el.getAttribute("data-source") ?? "") in next &&
          (el.getAttribute("data-target") ?? "") in next
        );
      });
    });
  }, []);
  // Step zooms (the zoom buttons, keyboard, reset) ease between the two sizes; wheel and pinch zoom stay direct.
  const lastZoom = useRef(zoom);
  useLayoutEffect(() => {
    const from = lastZoom.current;
    lastZoom.current = zoom;
    const pl = plane.current;
    const el = canvas.current;
    if (!pl || !el || from === zoom || Math.abs(zoom - from) < 0.2) return;
    // A step goes from one zoom step to the next, or back to 100 %; a wheel zoom never lands on a step from one.
    const steps = ZOOMS as readonly number[];
    if (!steps.includes(zoom) || (!steps.includes(from) && zoom !== 1)) return;
    const before = boardView(); // the scroll position from before this zoom (scroll events come later)
    easeZoom(pl, from, zoom, { x: el.scrollLeft - before.left, y: el.scrollTop - before.top });
  }, [zoom]);
  // A soft light follows the mouse over a sticker (CSS variables read by .board-card::before).
  useEffect(() => {
    const el = canvas.current;
    if (!shown || !el) return;
    let frame = 0;
    let last: PointerEvent | null = null;
    const paint = () => {
      frame = 0;
      const target = last?.target;
      const card = target instanceof Element ? target.closest<HTMLElement>(".board-card") : null;
      if (!last || !card) return;
      const r = card.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      card.style.setProperty(
        "--motion-mx",
        `${Math.round(((last.clientX - r.left) / r.width) * 100)}%`,
      );
      card.style.setProperty(
        "--motion-my",
        `${Math.round(((last.clientY - r.top) / r.height) * 100)}%`,
      );
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !contentMotion()) return;
      last = e;
      if (frame === 0) frame = requestAnimationFrame(paint);
    };
    el.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      el.removeEventListener("pointermove", onMove);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [shown]);

  if (!shown) return null;

  const selected = getSelection();
  const visibleIds = new Set(cards.map((c) => c.id));
  const shape = new Map(cards.map((c) => [c.id, c.shape]));
  const scaleOf = () => uiScale() * boardView().zoom;
  /** Where a viewport point is on the board (board pixels, before UI size and zoom). */
  const toPlane = (cx: number, cy: number): { x: number; y: number } => {
    const r = plane.current!.getBoundingClientRect();
    const s = scaleOf();
    return { x: (cx - r.left) / s, y: (cy - r.top) / s };
  };

  // Places and sizes as drawn now, with a drag or a resize in progress.
  const box = (id: string): Box => {
    const p = stored[id]!;
    const s = sizeOf(p, shape.get(id));
    let b: Box = { x: p.x, y: p.y, ...s };
    if (drag?.ids.includes(id)) b = { ...b, x: b.x + drag.dx, y: b.y + drag.dy };
    if (resize?.id === id) b = { ...b, w: resize.w, h: resize.h };
    return b;
  };
  const boxes = new Map(cards.map((c) => [c.id, box(c.id)]));

  let right = 0;
  let bottom = 0;
  for (const b of boxes.values()) {
    right = Math.max(right, b.x + b.w);
    bottom = Math.max(bottom, b.y + b.h);
  }
  // The stickers' extent plus a small margin. Filling the visible area is left to CSS (min 100%): sizing the plane
  // from the measured client size fed back into the scrollbars and made them flicker.
  const planeW = right + GAP;
  const planeH = bottom + GAP;

  const frames = Object.entries(groups).flatMap(([g, ids]) => {
    const bs = ids.filter((id) => boxes.has(id)).map((id) => boxes.get(id)!);
    if (bs.length < 2) return [];
    const x = Math.min(...bs.map((b) => b.x)) - 8;
    const y = Math.min(...bs.map((b) => b.y)) - 8;
    const x2 = Math.max(...bs.map((b) => b.x + b.w)) + 8;
    const y2 = Math.max(...bs.map((b) => b.y + b.h)) + 8;
    return [{ g, x, y, w: x2 - x, h: y2 - y, count: bs.length }];
  });

  const connectFrom = getConnectFrom();
  const connectOptions = cards.filter((c) => c.id !== connectFrom);
  const canGroup = [...selected].filter((id) => visibleIds.has(id)).length >= 2;
  const canUngroup = [...selected].some((id) => groupOf(groups, id) !== undefined);

  const open = (id: string) => {
    void openNote(id);
    openedFromBoard();
  };

  // A link chip in a sticker: an outside address opens in a new tab, a note link opens that note.
  const openRun = (r: Run) => {
    if (!r.href) return;
    if (r.link === "url") {
      if (!openOutside(r.href))
        showToast(t("board.link.notOpenable", "That address cannot be opened."), undefined, 4000);
      return;
    }
    const parts = parseNoteLinkInside(r.href);
    const found = parts ? resolveLink(parts.target) : null;
    const key = found?.state === "ok" ? found.keys[0] : undefined;
    if (key) open(key);
    else showToast(t("link.missing", "No note matches this link."), undefined, 4000);
  };

  const boardName = (b: { name: string }, i: number): string =>
    b.name ||
    (i === 0 ? t("board.defaultName", "Board") : t("board.newName", "Board {n}", { n: i + 1 }));
  const activeName = (() => {
    const list = store.boards();
    const i = list.findIndex((b) => b.id === store.activeId());
    const b = list[i];
    return b ? boardName(b, i) : "";
  })();
  const submitName = () => {
    if (!nameDlg) return;
    const v = nameDlg.value.trim();
    if (v === "") return;
    if (nameDlg.mode === "new") store.createBoard(v);
    else store.renameBoard(store.activeId(), v);
    setNameDlg(null);
  };
  const doDeleteBoard = () => {
    const id = store.activeId();
    const name = activeName;
    if (!store.deleteBoard(id)) return;
    showToast(
      t("board.deleted", 'Board "{name}" was deleted. Its notes are untouched.', { name }),
      { label: t("board.undo", "Undo"), run: () => store.restoreBoard(id) },
      8000,
    );
  };

  const titleOf = (id: string): string => {
    const e = getEntry(id);
    return e && !e.untitled ? e.title : t("sidebar.untitled", "Untitled");
  };

  // ---- editing inside a sticker ----
  // One writer per note: the main editor first writes what it holds for the note and lets go of it, then the
  // sticker editor binds to the stored note. A note the main editor cannot save (conflict, failed save) is left
  // to the main editor.
  const startEdit = async (id: string) => {
    if (editing === id) return;
    if (!canWrite()) {
      showToast(
        t("board.edit.readonly", "Notes cannot be changed in this tab now."),
        undefined,
        4000,
      );
      return;
    }
    if (isOpenInWindow(id)) {
      // Its own window edits this note: a second editor here would be a second writer.
      showToast(
        t("board.edit.inWindow", "This note is open in its own window."),
        {
          label: t("editor.showWindow", "Show that window"),
          run: () => postWindows({ type: "focus", noteId: id }),
        },
        6000,
      );
      return;
    }
    setEditing(null);
    await flushPending(id);
    if (selectedId() === id) {
      const st = getBindingStatus();
      if (st.conflict || st.saveFailed || st.missing !== null) {
        showToast(
          t(
            "board.edit.openFirst",
            "Resolve this note in the editor first: open it with Ctrl+Enter.",
          ),
          undefined,
          5000,
        );
        return;
      }
      closeNote();
    }
    setSelection([id]);
    setEditing(id);
  };

  // ---- connections ----
  const sources = new Map<string, LinkedNote>();
  for (const c of cards) {
    const pv = previews.get(c.id);
    if (pv) sources.set(c.id, { body: pv.body, links: pv.links });
  }
  const edges = deriveEdges(sources, visibleIds, resolveEdgeTarget);
  const edgeOf = (id: string): Edge | undefined => edges.find((e) => e.id === id);

  const connect = async (source: string, target: string) => {
    const r = await connectNotes(source, target);
    if (r.status === "linked") {
      showToast(
        t("board.linked", 'Linked "{from}" to "{to}".', {
          from: titleOf(source),
          to: titleOf(target),
        }),
        {
          label: t("board.undo", "Undo"),
          run: () =>
            void r.undo().then((ok) => {
              if (!ok)
                showToast(
                  t("board.undoFailed", "The note changed since, so the link was left in place."),
                  undefined,
                  5000,
                );
            }),
        },
        8000,
      );
    } else if (r.status === "exists") {
      showToast(t("board.alreadyLinked", "These notes are already linked."), undefined, 3000);
    } else {
      showToast(
        r.status === "elsewhere"
          ? t(
              "board.link.elsewhere",
              "That note is being edited in another window. Take over editing there first.",
            )
          : r.status === "readonly"
            ? t("board.link.readonly", "That note cannot be changed now.")
            : r.status === "unsupported"
              ? t("board.link.unsupported", "A link cannot be added at the end of that note.")
              : t("board.link.failed", "The link could not be added. Nothing was changed."),
        undefined,
        5000,
      );
    }
  };

  /** Asks to remove an edge: the dialog lists the exact link texts; nothing is written before the user confirms. */
  const askDisconnect = async (edge: Edge) => {
    setEdgeMenu(null);
    if (!canWrite()) {
      showToast(t("board.link.readonly", "That note cannot be changed now."), undefined, 4000);
      return;
    }
    const plan = await planDisconnect(edge);
    if (plan) setConfirm(plan);
    else showToast(t("board.unlink.gone", "That link is no longer in the note."), undefined, 4000);
  };
  const doDisconnect = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    const r = await applyDisconnect(confirm);
    setBusy(false);
    setConfirm(null);
    setEdgeSel(null);
    if (r.status === "removed") {
      showToast(
        t("board.unlinked", 'Removed the link from "{from}".', { from: titleOf(confirm.source) }),
        {
          label: t("board.undo", "Undo"),
          run: () =>
            void r.undo().then((ok) => {
              if (!ok)
                showToast(
                  t("board.undoFailed", "The note changed since, so the link was left in place."),
                  undefined,
                  5000,
                );
            }),
        },
        8000,
      );
    } else {
      showToast(
        r.status === "changed"
          ? t("board.unlink.changed", "The note changed, so nothing was removed. Try again.")
          : r.status === "elsewhere"
            ? t(
                "board.link.elsewhere",
                "That note is being edited in another window. Take over editing there first.",
              )
            : t("board.link.readonly", "That note cannot be changed now."),
        undefined,
        5000,
      );
    }
  };

  const linkTargetAt = (x: number, y: number, source: string): string | null => {
    let best: { id: string; z: number } | null = null;
    for (const c of cards) {
      if (c.id === source) continue;
      const b = boxes.get(c.id)!;
      if (x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) continue;
      const z = stored[c.id]!.z;
      if (!best || z > best.z) best = { id: c.id, z };
    }
    return best?.id ?? null;
  };
  const onLinkDown = (e: PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const at = toPlane(e.clientX, e.clientY);
    linkRef.current = { id, pointer: e.pointerId, x: at.x, y: at.y, target: null };
    setLinking(linkRef.current);
  };
  const onLinkMove = (e: PointerEvent) => {
    const l = linkRef.current;
    if (l?.pointer !== e.pointerId) return;
    const at = toPlane(e.clientX, e.clientY);
    linkRef.current = { ...l, x: at.x, y: at.y, target: linkTargetAt(at.x, at.y, l.id) };
    setLinking(linkRef.current);
  };
  const onLinkUp = (e: PointerEvent) => {
    const l = linkRef.current;
    if (l?.pointer !== e.pointerId) return;
    linkRef.current = null;
    setLinking(null);
    if (e.type === "pointerup" && l.target) void connect(l.id, l.target);
  };

  // ---- sticker menu ----
  const menuCard = cardMenu ? cards.find((c) => c.id === cardMenu.id) : undefined;
  const restyle = (id: string, style: Parameters<typeof setNoteStyle>[1]) => {
    setCardMenu(null);
    if (!canWrite()) {
      showToast(t("board.link.readonly", "That note cannot be changed now."), undefined, 4000);
      return;
    }
    void setNoteStyle(id, style).catch(() =>
      showToast(t("board.style.failed", "The style could not be changed."), undefined, 4000),
    );
  };
  const setPreset = (id: string, p: SizePreset) => {
    setCardMenu(null);
    store.resize(id, presetSize(p, shape.get(id)), boxes.get(id)!);
  };
  const presetName = (p: SizePreset): string =>
    p === "small"
      ? t("board.size.small", "Small")
      : p === "large"
        ? t("board.size.large", "Large")
        : t("board.size.medium", "Medium");
  const onCardContext = (e: MouseEvent, id: string) => {
    if ((e.target as HTMLElement).closest(".board-card-editor-wrap")) return; // the text editor keeps its own menu
    e.preventDefault();
    if (!selected.has(id)) setSelection(expandSelection(groups, [id]));
    setEdgeMenu(null);
    setCardMenu({ id, x: e.clientX, y: e.clientY });
  };

  // ---- cards ----
  const onPointerDown = (e: PointerEvent, id: string) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".board-card-editor-wrap, .board-card-actions, .r-link"))
      return;
    const group = expandSelection(groups, [id]);
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      if (selected.has(id)) for (const m of group) next.delete(m);
      else for (const m of group) next.add(m);
      setSelection(next);
      return;
    }
    const sel = selected.has(id) ? selected : group;
    if (sel !== selected) setSelection(sel);
    const b = boxes.get(id)!;
    store.raise(id, b);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = {
      id,
      ids: [...sel].filter((m) => visibleIds.has(m)),
      pointer: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      scale: scaleOf(),
      moved: false,
      dx: 0,
      dy: 0,
    };
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = dragRef.current;
    if (d?.pointer !== e.pointerId) return;
    const dx = (e.clientX - d.sx) / d.scale;
    const dy = (e.clientY - d.sy) / d.scale;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    d.moved = true;
    const c = clampDelta(stored, d.ids, dx, dy);
    d.dx = c.dx;
    d.dy = c.dy;
    setDrag({ ...d });
  };
  const onPointerUp = (e: PointerEvent) => {
    const d = dragRef.current;
    if (d?.pointer !== e.pointerId) return;
    dragRef.current = null;
    setDrag(null);
    if (d.moved && e.type === "pointerup") store.moveMany(d.ids, d.dx, d.dy);
    else if (!d.moved) setSelection(expandSelection(groups, [d.id])); // a plain click selects only this one
  };
  const onKeyDown = (e: KeyboardEvent, id: string) => {
    if ((e.target as HTMLElement).closest(".board-card-editor-wrap, .board-card-actions, .r-link"))
      return;
    if (e.isComposing || isImeProcessKey(e)) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setCardMenu({ id, x: r.left + 24, y: r.top + 24 });
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      open(id);
      return;
    }
    if (e.ctrlKey || e.metaKey) return;
    if (e.altKey) {
      const b = boxes.get(id)!;
      const to = keyResize(e.key, e.shiftKey, b);
      if (!to) return;
      e.preventDefault();
      store.resize(id, to, b);
      return;
    }
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      void startEdit(id);
      return;
    }
    if (e.key === " ") {
      e.preventDefault();
      const group = expandSelection(groups, [id]);
      const next = new Set(selected);
      for (const m of group) {
        if (selected.has(id)) next.delete(m);
        else next.add(m);
      }
      setSelection(next);
      return;
    }
    const to = keyMove(e.key, e.shiftKey, { x: 0, y: 0 });
    if (!to) return;
    e.preventDefault();
    const ids = selected.has(id) ? [...selected] : [...expandSelection(groups, [id])];
    store.moveMany(
      ids.filter((m) => visibleIds.has(m)),
      to.x,
      to.y,
    );
  };

  // ---- resize handle ----
  const onResizeDown = (e: PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const b = boxes.get(id)!;
    store.raise(id, b);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    resizeRef.current = {
      id,
      pointer: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      scale: scaleOf(),
      w0: b.w,
      h0: b.h,
      w: b.w,
      h: b.h,
    };
  };
  const onResizeMove = (e: PointerEvent) => {
    const r = resizeRef.current;
    if (r?.pointer !== e.pointerId) return;
    r.w = r.w0 + (e.clientX - r.sx) / r.scale;
    r.h = r.h0 + (e.clientY - r.sy) / r.scale;
    const c = clampSize(r);
    setResize({ ...r, w: c.w, h: c.h });
  };
  const onResizeUp = (e: PointerEvent) => {
    const r = resizeRef.current;
    if (r?.pointer !== e.pointerId) return;
    resizeRef.current = null;
    setResize(null);
    if (e.type !== "pointerup") return;
    const b = boxes.get(r.id)!;
    store.resize(r.id, { w: r.w, h: r.h }, b);
  };

  // ---- rubber band ----
  const onPlaneDown = (e: PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".board-card, .board-edge")) return;
    setEdgeSel(null);
    const at = toPlane(e.clientX, e.clientY);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    bandRef.current = {
      pointer: e.pointerId,
      x0: at.x,
      y0: at.y,
      x1: at.x,
      y1: at.y,
      additive,
      base: additive ? selected : new Set(),
      moved: false,
    };
  };
  const onPlaneMove = (e: PointerEvent) => {
    const b = bandRef.current;
    if (b?.pointer !== e.pointerId) return;
    const at = toPlane(e.clientX, e.clientY);
    b.x1 = at.x;
    b.y1 = at.y;
    if (!b.moved && Math.hypot(at.x - b.x0, at.y - b.y0) * scaleOf() < DRAG_THRESHOLD) return;
    b.moved = true;
    const r: Box = {
      x: Math.min(b.x0, b.x1),
      y: Math.min(b.y0, b.y1),
      w: Math.abs(b.x1 - b.x0),
      h: Math.abs(b.y1 - b.y0),
    };
    const hit = cards.filter((c) => intersects(r, boxes.get(c.id)!)).map((c) => c.id);
    setSelection(new Set([...b.base, ...expandSelection(groups, hit)]));
    setBand({ ...b });
  };
  const onPlaneUp = (e: PointerEvent) => {
    const b = bandRef.current;
    if (b?.pointer !== e.pointerId) return;
    bandRef.current = null;
    setBand(null);
    if (!b.moved && !b.additive) setSelection([]);
  };

  // ---- drop of a note dragged from the sidebar ----
  const onDragOver = (e: DragEvent) => {
    if (!hasNoteDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  };
  const onDrop = (e: DragEvent) => {
    if (!hasNoteDrag(e)) return;
    e.preventDefault();
    const id = e.dataTransfer?.getData(NOTE_MIME);
    const entry = id ? allEntries().find((n) => n.id === id) : undefined;
    if (!id || entry?.trashedAt !== null || entry.archived) return;
    const at = toPlane(e.clientX, e.clientY);
    const s = sizeOf(stored[id], entry.shape);
    const to = { x: Math.max(0, at.x - s.w / 2), y: Math.max(0, at.y - 16) };
    if (store.has(id)) store.move(id, to, null);
    else store.add(id, null, to);
    setSelection([id]);
  };

  const onBoardKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || isImeProcessKey(e)) return;
    if ((e.target as HTMLElement).closest(".board-card-editor-wrap")) return;
    if ((e.key === "Delete" || e.key === "Backspace") && edgeSel !== null) {
      const edge = edgeOf(edgeSel);
      const target = e.target as HTMLElement;
      if (edge && (target.closest(".board-edges") || target === canvas.current)) {
        e.preventDefault();
        void askDisconnect(edge);
        return;
      }
    }
    if (e.key === "Escape" && edgeSel !== null) {
      e.preventDefault();
      setEdgeSel(null);
      return;
    }
    if (e.key === "Escape" && selected.size > 0 && cardMenu === null && edgeMenu === null) {
      e.preventDefault();
      setSelection([]);
    }
  };

  const bandBox: Box | null = band
    ? {
        x: Math.min(band.x0, band.x1),
        y: Math.min(band.y0, band.y1),
        w: Math.abs(band.x1 - band.x0),
        h: Math.abs(band.y1 - band.y0),
      }
    : null;

  useEffect(() => {
    if (!helpOpen) return;
    const away = (e: PointerEvent) => {
      if (!helpRef.current?.contains(e.target as Node)) setHelpOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [helpOpen]);

  const boardHint = t(
    "board.hint",
    "Drag a sticker, or focus it and use the arrow keys (Shift for larger steps) to move it; Alt+arrows resize it. Enter, F2 or a double-click edits the note in place; Ctrl+Enter opens it. Drag from the dot on a sticker's edge to another sticker to link the two notes.",
  );

  return (
    <section
      class="board-pane"
      ref={paneEl}
      data-testid="board"
      aria-label={t("board.label", "Sticky board")}
      onKeyDown={onBoardKeyDown}
    >
      <div class="board-head">
        <span class="board-hint sr-only" id="board-hint">
          {boardHint}
        </span>
        <span class="board-switcher" data-testid="board-switcher">
          <select
            class="field board-select"
            data-testid="board-select"
            aria-label={t("board.switch", "Board")}
            value={store.activeId()}
            onChange={(e) => store.switchBoard(e.currentTarget.value)}
          >
            {store.boards().map((b, i) => (
              <option key={b.id} value={b.id}>
                {boardName(b, i)}
              </option>
            ))}
          </select>
          <button
            type="button"
            class="btn"
            data-testid="board-new"
            onClick={() =>
              setNameDlg({
                mode: "new",
                value: t("board.newName", "Board {n}", { n: store.boards().length + 1 }),
              })
            }
          >
            {t("board.new", "New board")}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="board-rename"
            onClick={() => setNameDlg({ mode: "rename", value: activeName })}
          >
            {t("board.rename", "Rename")}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="board-delete"
            disabled={store.boards().length < 2}
            onClick={doDeleteBoard}
          >
            {t("board.delete", "Delete board")}
          </button>
          {store.deletedBoards().length > 0 && (
            <select
              class="field board-select"
              data-testid="board-restore"
              aria-label={t("board.restore", "Restore a deleted board")}
              value=""
              onChange={(e) => {
                if (e.currentTarget.value) store.restoreBoard(e.currentTarget.value);
              }}
            >
              <option value="">{t("board.restore.choose", "Restore a deleted board…")}</option>
              {store.deletedBoards().map((b, i) => (
                <option key={b.id} value={b.id}>
                  {b.name || t("board.defaultName", "Board") + ` (${i + 1})`}
                </option>
              ))}
            </select>
          )}
        </span>
        <span class="board-tools">
          <span class="board-help" ref={helpRef}>
            <button
              type="button"
              class="btn board-help-btn"
              data-testid="board-help"
              aria-label={t("board.help", "How the board works")}
              aria-expanded={helpOpen}
              aria-controls="board-help-pop"
              onClick={() => setHelpOpen((o) => !o)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && helpOpen) {
                  e.stopPropagation();
                  setHelpOpen(false);
                }
              }}
            >
              ?
            </button>
            {helpOpen && (
              <div class="board-help-pop" id="board-help-pop" data-testid="board-help-pop">
                {boardHint}
              </div>
            )}
          </span>
          <button
            type="button"
            class="btn"
            data-testid="board-group"
            disabled={!canGroup}
            onClick={() => groupSelection(visibleIds)}
          >
            {t("board.group", "Group")}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="board-ungroup"
            disabled={!canUngroup}
            onClick={() => ungroupSelection()}
          >
            {t("board.ungroup", "Ungroup")}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="board-zoom-out"
            aria-label={t("board.zoomOut", "Zoom out the board")}
            disabled={zoom <= ZOOMS[0]}
            onClick={() => stepZoom(-1)}
          >
            −
          </button>
          <button
            type="button"
            class="btn"
            data-testid="board-zoom-reset"
            aria-label={t("board.zoomReset", "Board zoom {percent}%. Reset to 100%", {
              percent: Math.round(zoom * 100),
            })}
            onClick={() => resetZoom()}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            class="btn"
            data-testid="board-zoom-in"
            aria-label={t("board.zoomIn", "Zoom in the board")}
            disabled={zoom >= ZOOMS[ZOOMS.length - 1]!}
            onClick={() => stepZoom(1)}
          >
            +
          </button>
        </span>
      </div>
      <div
        class="board-canvas"
        ref={canvas}
        tabIndex={-1}
        data-testid="board-canvas"
        onScroll={(e) =>
          setBoardView({
            left: (e.currentTarget as HTMLElement).scrollLeft,
            top: (e.currentTarget as HTMLElement).scrollTop,
          })
        }
      >
        <div
          class="board-surface"
          style={{ width: `${planeW * zoom}px`, height: `${planeH * zoom}px` }}
        >
          <div
            class="board-plane"
            ref={plane}
            data-testid="board-plane"
            style={{
              width: `calc(100% / ${zoom})`,
              height: `calc(100% / ${zoom})`,
              transform: `scale(${zoom})`,
            }}
            onPointerDown={onPlaneDown}
            onPointerMove={onPlaneMove}
            onPointerUp={onPlaneUp}
            onPointerCancel={onPlaneUp}
            onDragOver={onDragOver}
            onDrop={onDrop}
          >
            {/* Copies of what leaves when another board opens, fading out (motion only; never rendered into). */}
            <div class="board-exit" ref={exitLayer} aria-hidden="true" />
            {cards.length === 0 && state.ready && (
              <p class="board-empty" data-testid="board-empty">
                {t(
                  "board.empty",
                  "No notes on the board yet. Use Add to board in a note's menu, or drag a note from the sidebar onto it.",
                )}
              </p>
            )}
            {frames.map((f) => (
              <div
                key={f.g}
                class="board-group"
                data-testid="board-group-frame"
                data-group={f.g}
                data-count={f.count}
                style={{ left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` }}
              />
            ))}
            <svg
              class="board-edges"
              width="100%"
              height="100%"
              aria-hidden={edges.length === 0 && !linking ? "true" : undefined}
            >
              <defs>
                <marker
                  id="board-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="8"
                  markerHeight="8"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0L10 5L0 10z" fill="currentColor" />
                </marker>
              </defs>
              {edges.map((edge) => {
                const a = boxes.get(edge.source)!;
                const z = boxes.get(edge.target)!;
                const back = edges.some(
                  (o) => o.source === edge.target && o.target === edge.source,
                );
                const seg = edgeSegment(a, z, back ? 6 : 0);
                const label = t(
                  "board.edge.label",
                  "Link from {from} to {to}. Delete removes it.",
                  {
                    from: titleOf(edge.source),
                    to: titleOf(edge.target),
                  },
                );
                return (
                  <g
                    key={edge.id}
                    class="board-edge"
                    data-testid="board-edge"
                    data-source={edge.source}
                    data-target={edge.target}
                    data-selected={edgeSel === edge.id ? "" : undefined}
                    role="button"
                    tabIndex={0}
                    aria-label={label}
                    onPointerDown={(e: PointerEvent) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      setEdgeSel(edge.id);
                      setSelection([]);
                      const el = e.currentTarget as unknown as SVGElement;
                      el.focus();
                      // Some engines do not focus an SVG element; the canvas then takes the Delete key.
                      if (document.activeElement !== el) canvas.current?.focus();
                      endEdgeHold();
                      const { clientX: x, clientY: y } = e;
                      edgeHold.current = {
                        x,
                        y,
                        timer: window.setTimeout(() => {
                          openEdgeMenu(edge.id, x, y);
                        }, EDGE_HOLD_MS),
                      };
                    }}
                    onPointerMove={(e: PointerEvent) => {
                      const h = edgeHold.current;
                      if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > EDGE_HOLD_SLOP)
                        endEdgeHold();
                    }}
                    onPointerUp={endEdgeHold}
                    onPointerCancel={endEdgeHold}
                    onPointerLeave={endEdgeHold}
                    onDblClick={(e: MouseEvent) => {
                      e.stopPropagation();
                      openEdgeMenu(edge.id, e.clientX, e.clientY);
                    }}
                    onFocus={() => setEdgeSel(edge.id)}
                    onContextMenu={(e: MouseEvent) => {
                      e.preventDefault();
                      openEdgeMenu(edge.id, e.clientX, e.clientY);
                    }}
                  >
                    <line class="board-edge-hit" x1={seg.x1} y1={seg.y1} x2={seg.x2} y2={seg.y2} />
                    <line
                      class="board-edge-line"
                      x1={seg.x1}
                      y1={seg.y1}
                      x2={seg.x2}
                      y2={seg.y2}
                      marker-end="url(#board-arrow)"
                    />
                  </g>
                );
              })}
              {linking && (
                <line
                  class="board-edge-line board-edge-draft"
                  data-testid="board-edge-draft"
                  x1={borderToward(boxes.get(linking.id)!, linking.x, linking.y).x}
                  y1={borderToward(boxes.get(linking.id)!, linking.x, linking.y).y}
                  x2={linking.x}
                  y2={linking.y}
                  marker-end="url(#board-arrow)"
                />
              )}
            </svg>
            {cards.map((c) => {
              const b = boxes.get(c.id)!;
              const z = stored[c.id]!.z;
              const v = noteColorVars(c.color);
              const blocks = previews.get(c.id)?.blocks ?? [];
              const title = c.untitled ? t("sidebar.untitled", "Untitled") : c.title;
              const grouped = groupOf(groups, c.id) !== undefined;
              return (
                <div
                  key={c.id}
                  class="board-card"
                  data-testid="board-card"
                  data-id={c.id}
                  data-color={c.color}
                  data-shape={c.shape}
                  data-x={b.x}
                  data-y={b.y}
                  data-w={b.w}
                  data-h={b.h}
                  data-selected={selected.has(c.id) ? "" : undefined}
                  data-grouped={grouped ? "" : undefined}
                  data-dragging={drag?.moved && drag.ids.includes(c.id) ? "" : undefined}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected.has(c.id)}
                  aria-label={
                    `${title}. ${styleLabel({ color: c.color, shape: c.shape })}` +
                    (grouped ? `. ${t("board.grouped", "In a group")}` : "")
                  }
                  aria-describedby="board-hint"
                  style={{
                    left: `${b.x}px`,
                    top: `${b.y}px`,
                    width: `${b.w}px`,
                    height: `${b.h}px`,
                    zIndex: String(z + 1),
                    background: `var(${v.bg})`,
                    color: `var(${v.text})`,
                    borderColor: `var(${v.border})`,
                    borderRadius: `var(${noteShapeVar(c.shape)})`,
                  }}
                  onPointerDown={(e) => onPointerDown(e, c.id)}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                  data-editing={editing === c.id ? "" : undefined}
                  data-link-target={linking?.target === c.id ? "" : undefined}
                  onDblClick={(e) => {
                    if (
                      (e.target as HTMLElement).closest(
                        ".board-card-editor-wrap, .board-card-actions, .r-link",
                      )
                    )
                      return;
                    void startEdit(c.id);
                  }}
                  onKeyDown={(e) => onKeyDown(e, c.id)}
                  onContextMenu={(e) => onCardContext(e, c.id)}
                  onFocus={() => store.raise(c.id, b)}
                >
                  {editing !== c.id && <div class="board-card-title">{title}</div>}
                  {editing === c.id ? (
                    <StickerEditor
                      key={c.id}
                      id={c.id}
                      onClose={() => setEditing((cur) => (cur === c.id ? null : cur))}
                      onOpenNote={open}
                    />
                  ) : (
                    <div class="board-card-body" data-testid="board-card-body">
                      <Preview blocks={blocks} onLink={openRun} />
                    </div>
                  )}
                  <span class="board-card-actions">
                    <button
                      type="button"
                      class="board-act"
                      data-testid="board-edit"
                      aria-label={t("board.edit", "Edit {title}", { title })}
                      title={t("board.edit.title", "Edit the note here (Enter or double-click)")}
                      onClick={() => void startEdit(c.id)}
                    >
                      <Icon name="pencil" size="sm" />
                    </button>
                    <button
                      type="button"
                      class="board-act"
                      data-testid="board-open"
                      aria-label={t("board.open", "Open {title} in the editor", { title })}
                      title={t("board.open.title", "Open in the editor (Ctrl+Enter)")}
                      onClick={() => open(c.id)}
                    >
                      <Icon name="chevron" size="sm" />
                    </button>
                  </span>
                  <span
                    class="board-connect"
                    data-testid="board-connect"
                    role="presentation"
                    title={t("board.connect", "Drag to another sticker to link the notes")}
                    onPointerDown={(e) => onLinkDown(e, c.id)}
                    onPointerMove={onLinkMove}
                    onPointerUp={onLinkUp}
                    onPointerCancel={onLinkUp}
                  />
                  <span
                    class="board-resize"
                    data-testid="board-resize"
                    aria-hidden="true"
                    onPointerDown={(e) => onResizeDown(e, c.id)}
                    onPointerMove={onResizeMove}
                    onPointerUp={onResizeUp}
                    onPointerCancel={onResizeUp}
                  />
                </div>
              );
            })}
            {bandBox && (
              <div
                class="board-band"
                data-testid="board-band"
                style={{
                  left: `${bandBox.x}px`,
                  top: `${bandBox.y}px`,
                  width: `${bandBox.w}px`,
                  height: `${bandBox.h}px`,
                }}
              />
            )}
          </div>
        </div>
      </div>
      {edgeMenu && edgeOf(edgeMenu.id) && (
        <div
          class="board-edge-menu"
          role="menu"
          ref={edgeMenuEl}
          data-testid="board-edge-menu"
          style={inPane(edgeMenu.x, edgeMenu.y)}
        >
          <button
            type="button"
            role="menuitem"
            class="menu-item board-edge-remove"
            data-testid="board-edge-remove"
            onClick={() => void askDisconnect(edgeOf(edgeMenu.id)!)}
          >
            <Icon name="trash" size="sm" />
            {t("board.edge.remove", "Remove the link…")}
          </button>
        </div>
      )}
      {cardMenu && menuCard && (
        <div
          class="board-edge-menu board-card-menu"
          role="menu"
          ref={cardMenuEl}
          data-testid="board-card-menu"
          style={inPane(cardMenu.x, Math.min(cardMenu.y, Math.max(0, window.innerHeight - 420)))}
        >
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="board-menu-open"
            onClick={() => {
              setCardMenu(null);
              open(menuCard.id);
            }}
          >
            {t("board.menu.open", "Open in the editor")}
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="board-menu-edit"
            onClick={() => {
              setCardMenu(null);
              void startEdit(menuCard.id);
            }}
          >
            {t("board.menu.edit", "Edit here")}
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="board-menu-group"
            disabled={!canGroup}
            onClick={() => {
              setCardMenu(null);
              groupSelection(visibleIds);
            }}
          >
            {t("cmd.board.group", "Group selected stickers")}
            <span class="menu-key">{formatShortcut(GROUP_SHORTCUT, isMac())}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="board-menu-ungroup"
            disabled={!canUngroup}
            onClick={() => {
              setCardMenu(null);
              ungroupSelection();
            }}
          >
            {t("cmd.board.ungroup", "Ungroup selected stickers")}
            <span class="menu-key">{formatShortcut(UNGROUP_SHORTCUT, isMac())}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="board-menu-connect"
            disabled={cards.length < 2}
            onClick={() => {
              setCardMenu(null);
              startConnect(menuCard.id);
            }}
          >
            {t("cmd.board.connect", "Connect sticker to…")}
          </button>
          <div class="board-menu-label" role="presentation">
            {t("board.menu.color", "Colour")}
          </div>
          <div
            class="board-menu-swatches"
            role="group"
            aria-label={t("board.menu.color", "Colour")}
          >
            {NOTE_COLORS.map((col) => (
              <button
                key={col}
                type="button"
                role="menuitemradio"
                aria-checked={menuCard.color === col}
                class="board-swatch"
                data-testid={`board-menu-color-${col}`}
                data-color={col}
                title={colorName(col)}
                aria-label={colorName(col)}
                style={{
                  background: `var(${noteColorVars(col).bg})`,
                  borderColor: `var(${noteColorVars(col).border})`,
                }}
                onClick={() => restyle(menuCard.id, { color: col })}
              />
            ))}
          </div>
          <div class="board-menu-label" role="presentation">
            {t("board.menu.shape", "Shape")}
          </div>
          {NOTE_SHAPES.map((sh) => (
            <button
              key={sh}
              type="button"
              role="menuitemradio"
              aria-checked={menuCard.shape === sh}
              class="menu-item"
              data-testid={`board-menu-shape-${sh}`}
              onClick={() => restyle(menuCard.id, { shape: sh })}
            >
              <span class="menu-check" aria-hidden="true">
                {menuCard.shape === sh ? "✓" : ""}
              </span>
              {shapeName(sh)}
            </button>
          ))}
          <div class="board-menu-label" role="presentation">
            {t("board.menu.size", "Size")}
          </div>
          {SIZE_PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              role="menuitem"
              class="menu-item"
              data-testid={`board-menu-size-${p}`}
              onClick={() => setPreset(menuCard.id, p)}
            >
              {presetName(p)}
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="board-menu-remove"
            onClick={() => {
              setCardMenu(null);
              removeFromBoard(menuCard.id);
            }}
          >
            {t("cmd.note.removeFromBoard", "Remove from board")}
          </button>
        </div>
      )}
      <FormDialog
        open={nameDlg !== null}
        testid="board-name-dialog"
        title={
          nameDlg?.mode === "rename"
            ? t("board.rename.title", "Rename board")
            : t("board.new.title", "New board")
        }
        confirm={
          nameDlg?.mode === "rename"
            ? t("board.rename", "Rename")
            : t("board.new.confirm", "Create")
        }
        error={null}
        onCancel={() => setNameDlg(null)}
        onSubmit={submitName}
      >
        {nameDlg && (
          <NameField
            label={t("board.name", "Board name")}
            value={nameDlg.value}
            onInput={(v) => setNameDlg({ ...nameDlg, value: v })}
          />
        )}
      </FormDialog>
      <FormDialog
        open={connectFrom !== null}
        testid="board-connect-dialog"
        title={t("board.connect.title", "Connect to another sticker")}
        confirm={t("board.connect.confirm", "Connect")}
        error={null}
        onCancel={() => startConnect(null)}
        onSubmit={() => {
          const from = connectFrom;
          const to = connectOptions.some((c) => c.id === connectTo)
            ? connectTo
            : connectOptions[0]?.id;
          startConnect(null);
          if (from && to) void connect(from, to);
        }}
      >
        <label class="group-field">
          <span>
            {t("board.connect.from", 'Link from "{from}" to', {
              from: connectFrom ? titleOf(connectFrom) : "",
            })}
          </span>
          <select
            class="field"
            data-testid="board-connect-target"
            value={
              connectOptions.some((c) => c.id === connectTo) ? connectTo : connectOptions[0]?.id
            }
            onChange={(e) => setConnectTo(e.currentTarget.value)}
          >
            {connectOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {titleOf(c.id)}
              </option>
            ))}
          </select>
        </label>
      </FormDialog>
      <FormDialog
        open={confirm !== null}
        testid="board-unlink-dialog"
        title={t("board.unlink.title", "Remove link")}
        confirm={t("board.unlink.confirm", "Remove link")}
        error={null}
        onCancel={() => setConfirm(null)}
        onSubmit={() => void doDisconnect()}
      >
        {confirm && (
          <>
            <p class="dialog-note">
              {t(
                "board.unlink.note",
                'This removes the following link text from the note "{from}". The note "{to}" is not changed.',
                { from: titleOf(confirm.source), to: titleOf(confirm.target) },
              )}
            </p>
            <ul class="board-unlink-list" data-testid="board-unlink-list">
              {confirm.links.map((raw, i) => (
                <li key={i}>
                  <code>{raw}</code>
                </li>
              ))}
            </ul>
          </>
        )}
      </FormDialog>
    </section>
  );
}
