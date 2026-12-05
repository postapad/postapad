// The sticky board: notes the user put on it as stickers on a free canvas (desktop only). A sticker shows the note's
// colour and shape, its title and as much of the note as fits (rendered as text nodes, never innerHTML). Drag with
// the pointer or move with the arrow keys (Shift = bigger steps); Alt+arrows or the corner handle resize it.
// Select with a click (Shift/Ctrl/Cmd adds) or a rubber band, group the selection, and a group moves together.
// A double-click or Enter opens the note in the editor, which offers the way back. Everything here is per device.
import { isImeProcessKey } from "../ime-key";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { splitNoteSource } from "@postapad/core";
import { t, useLang } from "../i18n";
import { noteColorVars, noteShapeVar } from "../styles/note-presets";
import { styleLabel } from "../note-style/names";
import { allEntries, getText, openNote } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { NOTE_MIME, hasNoteDrag } from "../sidebar/note-drag";
import { useBoardAvailable } from "./device";
import { boardEntries } from "./entries";
import { previewBlocks, type Block, type Run } from "./excerpt";
import { expandSelection, groupOf } from "./groups";
import {
  CARD_H,
  CARD_W,
  DRAG_THRESHOLD,
  GAP,
  clampDelta,
  clampSize,
  keyMove,
  keyResize,
  sizeOf,
  type Area,
  type Positions,
} from "./layout";
import {
  boardView,
  getSelection,
  groupSelection,
  isBoardVisible,
  openedFromBoard,
  positionStore,
  resetZoom,
  setBoardView,
  setBoardWidth,
  setSelection,
  stepZoom,
  subscribeBoard,
  ungroupSelection,
  ZOOMS,
} from "./store";
import "./board.css";

const previews = new Map<string, { rev: string; title: string; blocks: Block[] }>();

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
];

function Runs({ runs }: { runs: Run[] }) {
  return (
    <>
      {runs.map((r, i) => {
        const cls = RUN_CLASS.filter(([k]) => r[k])
          .map(([, c]) => c)
          .join(" ");
        return cls ? (
          <span key={i} class={cls}>
            {r.text}
          </span>
        ) : (
          r.text
        );
      })}
    </>
  );
}

function Preview({ blocks }: { blocks: Block[] }): ComponentChildren {
  return blocks.map((b, i) => (
    <div
      key={i}
      class={`pv pv-${b.kind}`}
      data-level={b.kind === "heading" ? String(b.level) : undefined}
      style={
        b.kind === "item" || b.kind === "task" ? { paddingLeft: `${b.level * 12}px` } : undefined
      }
    >
      {b.kind === "item" && <span class="pv-mark">{b.marker}</span>}
      {b.kind === "task" && <span class="pv-mark">{b.checked ? "☑" : "☐"}</span>}
      <span class="pv-text" data-done={b.kind === "task" && b.checked ? "" : undefined}>
        <Runs runs={b.runs} />
      </span>
    </div>
  ));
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
  const [area, setArea] = useState<Area | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [resize, setResize] = useState<Resize | null>(null);
  const [band, setBand] = useState<Band | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const resizeRef = useRef<Resize | null>(null);
  const bandRef = useRef<Band | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLDivElement>(null);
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
    for (const c of cards) {
      const have = previews.get(c.id);
      if (have?.rev === c.rev && have.title === c.title) continue;
      void getText(c.id).then(
        (r) => {
          previews.set(c.id, {
            rev: r.rev,
            title: c.title,
            blocks: previewBlocks(splitNoteSource(r.text).body, c.title),
          });
          if (alive) bumpText((n) => n + 1);
        },
        () => undefined, // gone meanwhile: the list follows the store
      );
    }
    return () => {
      alive = false;
    };
  }, [shown, key]);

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

  // A sticker whose text does not fit fades out at its bottom edge.
  useLayoutEffect(() => {
    for (const el of canvas.current?.querySelectorAll<HTMLElement>(".board-card-body") ?? [])
      el.toggleAttribute("data-clipped", el.scrollHeight > el.clientHeight + 1);
  });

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
  const planeW = Math.max((area?.width ?? 0) / zoom, right + CARD_W + GAP);
  const planeH = Math.max((area?.height ?? 0) / zoom, bottom + CARD_H + GAP);

  const frames = Object.entries(groups).flatMap(([g, ids]) => {
    const bs = ids.filter((id) => boxes.has(id)).map((id) => boxes.get(id)!);
    if (bs.length < 2) return [];
    const x = Math.min(...bs.map((b) => b.x)) - 8;
    const y = Math.min(...bs.map((b) => b.y)) - 8;
    const x2 = Math.max(...bs.map((b) => b.x + b.w)) + 8;
    const y2 = Math.max(...bs.map((b) => b.y + b.h)) + 8;
    return [{ g, x, y, w: x2 - x, h: y2 - y, count: bs.length }];
  });

  const canGroup = [...selected].filter((id) => visibleIds.has(id)).length >= 2;
  const canUngroup = [...selected].some((id) => groupOf(groups, id) !== undefined);

  const open = (id: string) => {
    void openNote(id);
    openedFromBoard();
  };

  // ---- cards ----
  const onPointerDown = (e: PointerEvent, id: string) => {
    if (e.button !== 0) return;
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
    if (!d || d.pointer !== e.pointerId) return;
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
    if (!d || d.pointer !== e.pointerId) return;
    dragRef.current = null;
    setDrag(null);
    if (d.moved && e.type === "pointerup") store.moveMany(d.ids, d.dx, d.dy);
    else if (!d.moved) setSelection(expandSelection(groups, [d.id])); // a plain click selects only this one
  };
  const onKeyDown = (e: KeyboardEvent, id: string) => {
    if (e.isComposing || isImeProcessKey(e) || e.ctrlKey || e.metaKey) return;
    if (e.altKey) {
      const b = boxes.get(id)!;
      const to = keyResize(e.key, e.shiftKey, b);
      if (!to) return;
      e.preventDefault();
      store.resize(id, to, b);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      open(id);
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
    if (!r || r.pointer !== e.pointerId) return;
    r.w = r.w0 + (e.clientX - r.sx) / r.scale;
    r.h = r.h0 + (e.clientY - r.sy) / r.scale;
    const c = clampSize(r);
    setResize({ ...r, w: c.w, h: c.h });
  };
  const onResizeUp = (e: PointerEvent) => {
    const r = resizeRef.current;
    if (!r || r.pointer !== e.pointerId) return;
    resizeRef.current = null;
    setResize(null);
    if (e.type !== "pointerup") return;
    const b = boxes.get(r.id)!;
    store.resize(r.id, { w: r.w, h: r.h }, b);
  };

  // ---- rubber band ----
  const onPlaneDown = (e: PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".board-card")) return;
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
    if (!b || b.pointer !== e.pointerId) return;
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
    if (!b || b.pointer !== e.pointerId) return;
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
    if (e.key === "Escape" && selected.size > 0) {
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

  return (
    <section
      class="board-pane"
      data-testid="board"
      aria-label={t("board.label", "Sticky board")}
      onKeyDown={onBoardKeyDown}
    >
      <div class="board-head">
        <span class="board-hint" id="board-hint">
          {t(
            "board.hint",
            "Drag a sticker, or focus it and use the arrow keys (Shift for larger steps) to move it; Alt+arrows resize it. Double-click or Enter opens the note.",
          )}
        </span>
        <span class="board-tools">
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
            style={{ width: `${planeW}px`, height: `${planeH}px`, transform: `scale(${zoom})` }}
            onPointerDown={onPlaneDown}
            onPointerMove={onPlaneMove}
            onPointerUp={onPlaneUp}
            onPointerCancel={onPlaneUp}
            onDragOver={onDragOver}
            onDrop={onDrop}
          >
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
                data-count={f.count}
                style={{ left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` }}
              />
            ))}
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
                  onDblClick={() => open(c.id)}
                  onKeyDown={(e) => onKeyDown(e, c.id)}
                  onFocus={() => store.raise(c.id, b)}
                >
                  <div class="board-card-title">{title}</div>
                  <div class="board-card-body" data-testid="board-card-body">
                    <Preview blocks={blocks} />
                  </div>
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
    </section>
  );
}
