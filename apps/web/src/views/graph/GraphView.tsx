// Network graph of the notes: notes are nodes, links between them are edges. Drawn on a canvas (no markup is
// built from note text), laid out in short slices so the page stays responsive, with a keyboard-navigable
// list of the same nodes as the accessible alternative.
import { maybe } from "../../optional-env";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { allEntries, getNotesState, openNote, subscribeNotes } from "../../notes/store";
import { backlinksOf } from "../../notes/backlinks";
import { closeViews } from "../store";
import { buildGraph, filterOptions, MAX_NODES, type GraphFilter, type GraphModel } from "./model";
import { fitBounds, labelFont, labelHeight, MARGIN, placeLabels, spreadLayout } from "./fit";
import { initLayout, SETTLED, stepLayout, type Layout } from "./layout";

const MAX_ITERATIONS = 600;
const LIST_LIMIT = 200;
/** Up to this many nodes, every node shows its name on the canvas. */
const LABEL_MAX = 30;

const nodeName = (n: { label: string; untitled: boolean; cluster: boolean }): string =>
  n.cluster
    ? n.label === ""
      ? t("graph.noGroup", "(no group)")
      : n.label
    : n.untitled
      ? t("sidebar.untitled", "Untitled")
      : n.label;

interface View {
  x: number;
  y: number;
  k: number;
}

function draw(
  canvas: HTMLCanvasElement,
  model: GraphModel,
  layout: Layout,
  view: View,
  active: number,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const cs = getComputedStyle(canvas);
  const edge = cs.getPropertyValue("--text-muted").trim() || "#777";
  const fill = cs.getPropertyValue("--accent-solid").trim() || "#06c";
  const hot = cs.getPropertyValue("--text").trim() || "#000";
  const w = canvas.width;
  const h = canvas.height;
  // The canvas is drawn at 900 px and shown smaller: sizes are given in screen pixels.
  const shownW = canvas.getBoundingClientRect().width;
  const px = shownW > 0 ? Math.max(1, w / shownW) : 1;
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w / 2 + view.x, h / 2 + view.y);
  ctx.scale(view.k, view.k);
  const p = layout.pos;
  ctx.strokeStyle = edge;
  ctx.globalAlpha = 0.75;
  ctx.lineWidth = (1.5 * px) / view.k;
  ctx.beginPath();
  for (const e of model.edges) {
    ctx.moveTo(p[2 * e.from]!, p[2 * e.from + 1]!);
    ctx.lineTo(p[2 * e.to]!, p[2 * e.to + 1]!);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = fill;
  ctx.beginPath();
  model.nodes.forEach((n, i) => {
    const r = radius(n.size, n.degree);
    ctx.moveTo(p[2 * i]! + r, p[2 * i + 1]!);
    ctx.arc(p[2 * i]!, p[2 * i + 1]!, r, 0, Math.PI * 2);
  });
  ctx.fill();
  if (active >= 0) {
    const n = model.nodes[active]!;
    ctx.strokeStyle = hot;
    ctx.lineWidth = (2 * px) / view.k;
    ctx.beginPath();
    ctx.arc(
      p[2 * active]!,
      p[2 * active + 1]!,
      radius(n.size, n.degree) + 3 / view.k,
      0,
      Math.PI * 2,
    );
    ctx.stroke();
  }
  ctx.restore();
  // Labels are drawn in canvas pixels so they keep one size and can be kept apart from dots and each other.
  ctx.fillStyle = hot;
  ctx.textBaseline = "middle";
  if (model.nodes.length <= LABEL_MAX) {
    ctx.font = labelFont(px);
    const placed = placeLabels(
      model.nodes.map((n, i) => ({
        x: w / 2 + view.x + p[2 * i]! * view.k,
        y: h / 2 + view.y + p[2 * i + 1]! * view.k,
        r: radius(n.size, n.degree) * view.k,
        name: shortName(nodeName(n)),
        rank: i === active ? Infinity : n.degree,
      })),
      (text) => ctx.measureText(text).width,
      w,
      h,
      px,
    );
    placed.forEach((l, i) => {
      if (i !== active) ctx.fillText(l.text, l.x, l.y);
    });
  }
  if (active >= 0) {
    const n = model.nodes[active]!;
    ctx.font = labelFont(px, true);
    ctx.fillText(
      nodeName(n),
      w / 2 + view.x + p[2 * active]! * view.k + 8 * px,
      h / 2 + view.y + p[2 * active + 1]! * view.k - 8 * px,
    );
  }
  ctx.textBaseline = "alphabetic";
}

const shortName = (name: string): string => (name.length > 24 ? name.slice(0, 23) + "…" : name);

function radius(size: number, degree: number): number {
  return size > 1 ? 4 + Math.min(16, Math.sqrt(size)) : 3 + Math.min(5, Math.sqrt(degree));
}

export function GraphView() {
  useLang();
  const [filter, setFilter] = useState<GraphFilter>({
    group: "",
    topic: "",
    includeArchived: false,
  });
  const [rev, setRev] = useState(0);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [settled, setSettled] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewRef = useRef<View>({ x: 0, y: 0, k: 1 });
  const layoutRef = useRef<Layout | null>(null);
  const activeRef = useRef(-1);
  activeRef.current = active;

  // Recompute at most every 300 ms while notes are still being indexed (links appear as texts are read).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribeNotes(() => {
      timer ??= setTimeout(() => {
        timer = null;
        setRev((n) => n + 1);
      }, 300);
    });
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  const entries = allEntries();
  const options = useMemo(() => filterOptions(entries), [rev]);
  const model = useMemo(
    () => buildGraph(entries, filter, (id) => backlinksOf(id).map((b) => b.source), MAX_NODES),
    [rev, filter],
  );

  // Lay out in slices of at most ~10 ms, between frames.
  useEffect(() => {
    const layout = initLayout(model);
    layoutRef.current = layout;
    viewRef.current = { x: 0, y: 0, k: 1 };
    setSettled(false);
    setActive(-1);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = (): void => {
      if (stopped) return;
      const t0 = performance.now();
      do stepLayout(model, layout, 2);
      while (performance.now() - t0 < 10 && layout.iterations < MAX_ITERATIONS);
      const c = canvasRef.current;
      if (c) draw(c, model, layout, viewRef.current, activeRef.current);
      if (layout.energy > SETTLED && layout.iterations < MAX_ITERATIONS)
        timer = setTimeout(tick, 0);
      else {
        if (c) spreadLayout(layout.pos, model.nodes.length, c.width / c.height);
        fit(model, layout, viewRef.current, canvasRef.current);
        if (c) draw(c, model, layout, viewRef.current, activeRef.current);
        setSettled(true);
      }
    };
    timer = setTimeout(tick, 0);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [model]);

  const redraw = (): void => {
    const c = canvasRef.current;
    const l = layoutRef.current;
    if (c && l) draw(c, model, l, viewRef.current, activeRef.current);
  };
  useEffect(redraw, [active]);

  const zoomBy = (factor: number): void => {
    const v = viewRef.current;
    v.k = Math.max(0.1, Math.min(8, v.k * factor));
    redraw();
  };
  const fitView = (): void => {
    const l = layoutRef.current;
    if (!l) return;
    fit(model, l, viewRef.current, canvasRef.current);
    redraw();
  };

  const choose = (i: number): void => {
    const n = model.nodes[i];
    if (!n) return;
    if (n.cluster) setFilter({ ...filter, group: n.group === "" ? filter.group : n.group });
    else {
      void openNote(n.id);
      closeViews();
    }
  };

  // Pointer: drag pans, wheel zooms, click picks the nearest node.
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const toWorld = (ev: { clientX: number; clientY: number }): [number, number] => {
    const c = canvasRef.current!;
    const r = c.getBoundingClientRect();
    const sx = c.width / r.width;
    const v = viewRef.current;
    return [
      ((ev.clientX - r.left) * sx - c.width / 2 - v.x) / v.k,
      ((ev.clientY - r.top) * sx - c.height / 2 - v.y) / v.k,
    ];
  };
  const pick = (wx: number, wy: number): number => {
    const l = layoutRef.current;
    if (!l) return -1;
    let best = -1;
    let bestD = Infinity;
    model.nodes.forEach((n, i) => {
      const d = Math.hypot(l.pos[2 * i]! - wx, l.pos[2 * i + 1]! - wy);
      if (d <= radius(n.size, n.degree) + 4 / viewRef.current.k && d < bestD) {
        best = i;
        bestD = d;
      }
    });
    return best;
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = model.nodes
      .map((n, i) => ({ n, i }))
      .filter(({ n }) => q === "" || nodeName(n).toLowerCase().includes(q))
      .sort((a, b) => b.n.degree - a.n.degree || nodeName(a.n).localeCompare(nodeName(b.n)));
    return list;
  }, [model, query]);

  const onListKey = (e: KeyboardEvent): void => {
    if (e.isComposing) return;
    const key = e.key;
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
    const items = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      key === "Home" ? 0 : key === "End" ? items.length - 1 : at + (key === "ArrowDown" ? 1 : -1);
    const el = items[Math.max(0, Math.min(items.length - 1, next))];
    if (el) {
      e.preventDefault();
      el.focus();
    }
  };

  const status =
    model.mode === "clusters"
      ? t(
          "graph.status.clusters",
          "{total} notes are too many to draw one by one: each circle is a group. Choose a group to see its notes.",
          { total: model.total },
        )
      : model.mode === "top"
        ? t(
            "graph.status.top",
            "Showing the {shown} best connected of {total} notes. Narrow the filter to see the rest.",
            {
              shown: model.nodes.length,
              total: model.total,
            },
          )
        : t("graph.status.all", "{notes} notes, {links} links", {
            notes: model.nodes.length,
            links: model.edges.length,
          });

  return (
    <div
      class="graph"
      data-testid="graph-view"
      data-mode={model.mode}
      data-settled={settled ? "true" : undefined}
    >
      <div class="views-filters">
        <label>
          {t("graph.filter.group", "Group")}{" "}
          <select
            data-testid="graph-filter-group"
            value={filter.group}
            onChange={(e) => setFilter({ ...filter, group: e.currentTarget.value })}
          >
            <option value="">{t("views.filter.all", "All")}</option>
            {options.groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("graph.filter.topic", "Topic")}{" "}
          <select
            data-testid="graph-filter-topic"
            value={filter.topic}
            onChange={(e) => setFilter({ ...filter, topic: e.currentTarget.value })}
          >
            <option value="">{t("views.filter.all", "All")}</option>
            {options.topics.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            data-testid="graph-filter-archived"
            checked={filter.includeArchived}
            onChange={(e) =>
              setFilter({
                ...filter,
                includeArchived: e.currentTarget.checked,
              })
            }
          />{" "}
          {t("graph.filter.archived", "Include archived")}
        </label>
        <span class="graph-zoom" role="group" aria-label={t("graph.zoom", "Zoom")}>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="graph-zoom-out"
            aria-label={t("graph.zoomOut", "Zoom out")}
            onClick={() => zoomBy(1 / 1.3)}
          >
            −
          </button>
          <button type="button" class="btn btn--sm" data-testid="graph-fit" onClick={fitView}>
            {t("graph.fit", "Fit")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="graph-zoom-in"
            aria-label={t("graph.zoomIn", "Zoom in")}
            onClick={() => zoomBy(1.3)}
          >
            +
          </button>
        </span>
        {!getNotesState().indexed && (
          <span class="views-count" data-testid="graph-indexing">
            {t("sidebar.search.indexing", "Still reading notes; more results may appear.")}
          </span>
        )}
      </div>
      <p class="graph-status" role="status" data-testid="graph-status">
        {status}
      </p>
      <div class="graph-body">
        <canvas
          ref={canvasRef}
          class="graph-canvas"
          data-testid="graph-canvas"
          width={900}
          height={560}
          role="img"
          aria-label={t(
            "graph.canvas",
            "Network of notes and the links between them. The list next to it has the same notes.",
          )}
          onPointerDown={(e) => {
            drag.current = { x: e.clientX, y: e.clientY, moved: false };
            maybe(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d) {
              const c = canvasRef.current!;
              const s = c.width / c.getBoundingClientRect().width;
              if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) d.moved = true;
              if (d.moved) {
                viewRef.current.x += (e.clientX - d.x) * s;
                viewRef.current.y += (e.clientY - d.y) * s;
                d.x = e.clientX;
                d.y = e.clientY;
                redraw();
              }
              return;
            }
            const [wx, wy] = toWorld(e);
            const i = pick(wx, wy);
            if (i !== activeRef.current) setActive(i);
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            if (d && !d.moved) {
              const [wx, wy] = toWorld(e);
              choose(pick(wx, wy));
            }
          }}
          onWheel={(e) => {
            e.preventDefault();
            const v = viewRef.current;
            v.k = Math.max(0.1, Math.min(8, v.k * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
            redraw();
          }}
        />
        <div class="graph-list-wrap">
          <input
            type="search"
            class="graph-search"
            data-testid="graph-search"
            placeholder={t("graph.search", "Find a note in the graph")}
            aria-label={t("graph.search", "Find a note in the graph")}
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <ul class="graph-list" data-testid="graph-list" onKeyDown={onListKey}>
            {shown.slice(0, LIST_LIMIT).map(({ n, i }) => (
              <li key={n.id}>
                <button
                  type="button"
                  class="graph-item"
                  data-testid="graph-item"
                  data-note-id={n.cluster ? undefined : n.id}
                  onFocus={() => setActive(i)}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(i)}
                >
                  <span class="graph-item-name">{nodeName(n)}</span>{" "}
                  <span class="views-count">
                    {n.cluster
                      ? n.size === 1
                        ? t("graph.item.group.one", "1 note")
                        : t("graph.item.group", "{count} notes", { count: n.size })
                      : n.degree === 1
                        ? t("graph.item.links.one", "1 link")
                        : t("graph.item.links", "{count} links", { count: n.degree })}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {shown.length > LIST_LIMIT && (
            <p class="views-empty">
              {t("graph.list.more", "{count} more: type in the box to narrow the list.", {
                count: shown.length - LIST_LIMIT,
              })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** Zoom and centre so every dot and its label is in view. */
function fit(
  model: GraphModel,
  layout: Layout,
  view: View,
  canvas: HTMLCanvasElement | null,
): void {
  if (!canvas || model.nodes.length === 0) return;
  const ctx = canvas.getContext("2d");
  const shownW = canvas.getBoundingClientRect().width;
  const px = shownW > 0 ? Math.max(1, canvas.width / shownW) : 1;
  const named = ctx !== null && model.nodes.length <= LABEL_MAX;
  if (ctx) ctx.font = labelFont(px);
  const items = () =>
    model.nodes.map((n, i) => ({
      x: layout.pos[2 * i]!,
      y: layout.pos[2 * i + 1]!,
      r: radius(n.size, n.degree),
      labelW: named ? ctx.measureText(shortName(nodeName(n))).width : 0,
    }));
  let fitted = fitBounds(items(), canvas.width, canvas.height, px);
  // Wide names limit the width first; use the height that is left by stretching the layout vertically.
  const ys = items().map((n) => n.y);
  const spanY = Math.max(...ys) - Math.min(...ys);
  if (spanY > 1) {
    const maxR = Math.max(...items().map((n) => n.r));
    const room = canvas.height - 2 * MARGIN * px - 2 * maxR * fitted.k - labelHeight(px);
    const sy = Math.min(3, room / (spanY * fitted.k));
    if (sy > 1.05) {
      const mid = (Math.max(...ys) + Math.min(...ys)) / 2;
      for (let i = 0; i < model.nodes.length; i++)
        layout.pos[2 * i + 1] = mid + (layout.pos[2 * i + 1]! - mid) * sy;
      fitted = fitBounds(items(), canvas.width, canvas.height, px);
    }
  }
  view.k = fitted.k;
  view.x = fitted.x;
  view.y = fitted.y;
}
