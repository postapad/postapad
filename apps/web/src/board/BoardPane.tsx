// The sticky board: pinned notes as cards on a free canvas (desktop only). A card shows the note's colour and
// shape, its title and its first lines, all as text nodes (never innerHTML). Drag with the pointer or move with
// the arrow keys (Shift = bigger steps); click or Enter opens the note in the app. Places are per device.
import { useEffect, useRef, useState } from "preact/hooks";
import { splitNoteSource } from "@postapad/core";
import { t, useLang } from "../i18n";
import { noteColorVars, noteShapeVar } from "../styles/note-presets";
import { styleLabel } from "../note-style/names";
import { allEntries, getText, openNote } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { useBoardAvailable } from "./device";
import { boardEntries } from "./entries";
import { excerptLines } from "./excerpt";
import { DRAG_THRESHOLD, keyMove, placeOf, type Area, type Positions } from "./layout";
import { isBoardVisible, positionStore, setBoardVisible, subscribeBoard } from "./store";
import "./board.css";

const excerpts = new Map<string, { rev: string; lines: string[] }>();

function useTick(subscribe: (fn: () => void) => () => void): void {
  const [, set] = useState(0);
  useEffect(() => {
    const off = subscribe(() => set((n) => n + 1));
    set((n) => n + 1); // a change between the first render and this subscription
    return off;
  }, []);
}

interface Drag {
  id: string;
  pointer: number;
  sx: number;
  sy: number;
  ox: number;
  oy: number;
  zoom: number;
  moved: boolean;
  x: number;
  y: number;
}

export function BoardPane() {
  useLang();
  useTick(subscribeBoard);
  const available = useBoardAvailable();
  const shown = isBoardVisible() && available;
  const state = useNotes();
  const store = positionStore();
  useTick(store.subscribe);
  const [, bumpText] = useState(0);
  const [area, setArea] = useState<Area | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const canvas = useRef<HTMLDivElement>(null);

  const cards = state.ready ? boardEntries(allEntries()) : [];
  const key = cards.map((c) => `${c.id}:${c.rev}`).join("\n");

  // Places of notes that are gone are forgotten once the full list is known; nothing else is touched.
  useEffect(() => {
    if (state.ready) store.prune(new Set(allEntries().map((e) => e.id)));
  }, [state.ready, state.revision]);

  useEffect(() => {
    if (!shown) return;
    let alive = true;
    for (const c of cards) {
      if (excerpts.get(c.id)?.rev === c.rev) continue;
      void getText(c.id).then(
        (r) => {
          excerpts.set(c.id, {
            rev: r.rev,
            lines: excerptLines(splitNoteSource(r.text).body, c.title),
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
    const measure = () => setArea({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown]);

  if (!shown) return null;

  const stored: Positions = store.get();
  const placed = new Map(cards.map((c, i) => [c.id, placeOf(c.id, i, stored, area)]));
  const where = (id: string) => placed.get(id)!;

  const open = (id: string) => {
    void openNote(id);
    setBoardVisible(false);
  };

  const onPointerDown = (e: PointerEvent, id: string) => {
    if (e.button !== 0) return;
    const p = where(id);
    store.raise(id, p);
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const d: Drag = {
      id,
      pointer: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      ox: p.x,
      oy: p.y,
      zoom,
      moved: false,
      x: p.x,
      y: p.y,
    };
    dragRef.current = d;
    suppressClick.current = false;
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    const dx = (e.clientX - d.sx) / d.zoom;
    const dy = (e.clientY - d.sy) / d.zoom;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    d.moved = true;
    d.x = d.ox + dx;
    d.y = d.oy + dy;
    setDrag({ ...d });
  };
  const onPointerUp = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    dragRef.current = null;
    setDrag(null);
    if (d.moved && e.type === "pointerup") {
      suppressClick.current = true;
      store.move(d.id, { x: d.x, y: d.y }, area);
    }
  };
  const onClick = (id: string) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    open(id);
  };
  const onKeyDown = (e: KeyboardEvent, id: string) => {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open(id);
      return;
    }
    const to = keyMove(e.key, e.shiftKey, where(id));
    if (!to) return;
    e.preventDefault();
    store.move(id, to, area);
  };

  return (
    <section class="board-pane" data-testid="board" aria-label={t("board.label", "Sticky board")}>
      <div class="board-head">
        <span class="board-hint" id="board-hint">
          {t(
            "board.hint",
            "Drag a card, or focus it and use the arrow keys (Shift for larger steps) to move it. Enter opens the note.",
          )}
        </span>
      </div>
      <div class="board-canvas" ref={canvas} data-testid="board-canvas">
        {cards.length === 0 && state.ready && (
          <p class="board-empty" data-testid="board-empty">
            {t("board.empty", "Pin a note to put it on the board.")}
          </p>
        )}
        {cards.map((c) => {
          const p =
            drag && drag.id === c.id ? { ...where(c.id), x: drag.x, y: drag.y } : where(c.id);
          const v = noteColorVars(c.color);
          const lines = excerpts.get(c.id)?.lines ?? [];
          const title = c.untitled ? t("sidebar.untitled", "Untitled") : c.title;
          return (
            <div
              key={c.id}
              class="board-card"
              data-testid="board-card"
              data-id={c.id}
              data-color={c.color}
              data-shape={c.shape}
              data-x={p.x}
              data-y={p.y}
              data-dragging={drag?.id === c.id ? "" : undefined}
              role="button"
              tabIndex={0}
              aria-label={`${title}. ${styleLabel({ color: c.color, shape: c.shape })}`}
              aria-describedby="board-hint"
              style={{
                left: `${p.x}px`,
                top: `${p.y}px`,
                zIndex: String(p.z + 1),
                background: `var(${v.bg})`,
                color: `var(${v.text})`,
                borderColor: `var(${v.border})`,
                borderRadius: `var(${noteShapeVar(c.shape)})`,
              }}
              onPointerDown={(e) => onPointerDown(e, c.id)}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onClick={() => onClick(c.id)}
              onKeyDown={(e) => onKeyDown(e, c.id)}
              onFocus={() => store.raise(c.id, where(c.id))}
            >
              <div class="board-card-title">{title}</div>
              <div class="board-card-body">
                {lines.map((l, i) => (
                  <div key={i}>{l}</div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
