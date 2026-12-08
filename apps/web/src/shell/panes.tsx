// The movable panes of the main window: the group tree and the three detail panels. Each sits in one slot of the
// layout (left under the note list, right dock, bottom under the editor) or, for the group tree, in a window of its
// own. The default layout is today's shell. A narrow window ignores the placements (its sidebar and dock are
// overlays). Stacked panes can be resized by dragging the line between two of them; the height is remembered.
import {
  DEFAULT_LAYOUT,
  MOVABLE_PANES,
  PANE_HEIGHT,
  PANE_SLOTS,
  WINDOWABLE_PANES,
  canReorderPane,
  movePane,
  paneSlot,
  reorderPane,
  withPaneHeight,
  type Layout,
  type PaneId,
  type PaneSlot,
} from "@postapad/core";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { t, useLang } from "../i18n";
import { useNotes } from "../notes/useNotes";
import { BacklinksPanel } from "../panels/backlinks";
import { OutlinePanel } from "../panels/outline";
import { PropertiesPanel } from "../properties";
import { getSettings, setSettings } from "../settings";
import { GroupList } from "../sidebar/GroupList";
import {
  closeGroupsWindow,
  groupsWindowAvailable,
  isGroupsWindowOpen,
  openGroupsWindow,
} from "../sidebar/groups-host";
import { setBacklinksVisible, isBacklinksVisible } from "../panels/backlinks/store";
import { setOutlineVisible, isOutlineVisible } from "../panels/outline/store";
import { setPropertiesVisible, isPropertiesVisible } from "../properties/store";

/** Keep in sync with the narrow-window breakpoint in shell.css. */
export const narrowWindow = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(max-width: 700px)").matches;

/** The layout the shell draws: the saved one, or today's shell in a narrow window. */
export const effectiveLayout = (l: Layout): Layout => (narrowWindow() ? DEFAULT_LAYOUT : l);

const CLASS_OF: Record<string, PaneId> = {
  "properties-panel": "properties",
  "outline-panel": "outline",
  "backlinks-panel": "backlinks",
  "dock-groups": "groups",
};
const paneOfElement = (el: Element): PaneId | null => {
  for (const c of Array.from(el.classList)) if (CLASS_OF[c]) return CLASS_OF[c];
  return null;
};

function GroupsPane() {
  const st = useNotes();
  return (
    <div class="dock-groups" data-testid="dock-groups">
      <GroupList view={st.view} />
    </div>
  );
}

function PaneNode({ id }: { id: PaneId }) {
  switch (id) {
    case "properties":
      return <PropertiesPanel />;
    case "outline":
      return <OutlinePanel />;
    case "backlinks":
      return <BacklinksPanel />;
    case "groups":
      return <GroupsPane />;
    default:
      return null; // the note list is the sidebar itself
  }
}

const GRIP = 5;
/** Arrow keys on a line between panes move it this many px (Shift: five times as far). */
const KEY_STEP = 16;
const SEP_H = 9;

/** A line between two stacked panes as the control it is: where it sits and the height of the pane above it. */
interface Sep {
  id: PaneId;
  below: PaneId;
  top: number;
  value: number;
  max: number;
}

const zoomOf = (): number =>
  parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;

/** The lines between neighbouring panes of `box`, measured from the elements the panels render. */
function measureSeps(box: HTMLElement): Sep[] {
  const zoom = zoomOf();
  const boxRect = box.getBoundingClientRect();
  const out: Sep[] = [];
  for (const child of Array.from(box.children) as HTMLElement[]) {
    const prev = child.previousElementSibling as HTMLElement | null;
    const below = paneOfElement(child);
    const id = prev ? paneOfElement(prev) : null;
    if (!prev || !id || !below) continue;
    const value = Math.round(prev.getBoundingClientRect().height / zoom);
    const top = (child.getBoundingClientRect().top - boxRect.top) / zoom + box.scrollTop;
    out.push({
      id,
      below,
      top: Math.round(top - SEP_H / 2),
      value,
      max: Math.max(PANE_HEIGHT.min, Math.round(boxRect.height / zoom) - PANE_HEIGHT.min),
    });
  }
  return out;
}

/** Heights the user dragged panes to, applied to the elements the panels render. Cleared again when they are reset. */
function applySizes(box: HTMLElement, layout: Layout): void {
  for (const child of Array.from(box.children) as HTMLElement[]) {
    const id = paneOfElement(child);
    const px = id ? layout.sizes[id] : undefined;
    if (px !== undefined) {
      child.style.flex = "none";
      child.style.height = `${px}px`;
      child.style.maxHeight = "none";
      child.dataset.sized = "true";
    } else if (child.dataset.sized) {
      child.style.flex = "";
      child.style.height = "";
      child.style.maxHeight = "";
      delete child.dataset.sized;
    }
  }
}

/** A column of panes with draggable lines between them. `slot` is where it sits; `children` are its panes. */
export function PaneStack({
  slot,
  layout,
  className,
  testid,
  children,
}: {
  slot: PaneSlot;
  layout: Layout;
  className: string;
  testid: string;
  children: ComponentChildren;
}) {
  useLang();
  const ref = useRef<HTMLDivElement>(null);
  const [seps, setSeps] = useState<Sep[]>([]);
  const drag = useRef<{ el: HTMLElement; id: PaneId; y: number; h: number; zoom: number } | null>(
    null,
  );
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    applySizes(box, layout);
    // The lines follow the panes: measured after every render, when a panel appears or goes (it renders itself), and
    // whenever the column or a pane changes size.
    const measure = (): void => {
      const next = measureSeps(box);
      setSeps((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    const watch = (): void => {
      ro?.disconnect();
      ro?.observe(box);
      for (const child of Array.from(box.children)) ro?.observe(child);
    };
    const mo = new MutationObserver(() => {
      applySizes(box, getSettings().layout);
      watch();
      measure();
    });
    mo.observe(box, { childList: true });
    watch();
    measure();
    return () => {
      mo.disconnect();
      ro?.disconnect();
    };
  });
  /** Sets the height of the pane above a line from the keyboard (`null`: its natural share again). */
  const resizeBy = (sep: Sep, e: KeyboardEvent): void => {
    const big = e.shiftKey ? 5 : 1;
    // The height now: the saved one first (a second key can arrive before the panes were laid out again), else measured.
    const above = Array.from(ref.current?.children ?? []).find((c) => paneOfElement(c) === sep.id);
    const now =
      getSettings().layout.sizes[sep.id] ??
      (above ? Math.round(above.getBoundingClientRect().height / zoomOf()) : sep.value);
    const next =
      e.key === "ArrowUp"
        ? now - KEY_STEP * big
        : e.key === "ArrowDown"
          ? now + KEY_STEP * big
          : e.key === "Home"
            ? PANE_HEIGHT.min
            : e.key === "End"
              ? sep.max
              : e.key === "Enter" || e.key === "Delete"
                ? null
                : undefined;
    if (next === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const layout = getSettings().layout;
    setSettings({
      layout: withPaneHeight(layout, sep.id, next === null ? null : Math.min(sep.max, next)),
    });
  };
  /** The pane above the line the pointer is on, or null. */
  const lineAt = (e: PointerEvent): { el: HTMLElement; id: PaneId } | null => {
    const box = ref.current;
    if (!box) return null;
    for (const child of Array.from(box.children) as HTMLElement[]) {
      const prev = child.previousElementSibling as HTMLElement | null;
      if (!prev) continue;
      const id = paneOfElement(prev);
      if (!id || paneOfElement(child) === null) continue;
      if (Math.abs(e.clientY - child.getBoundingClientRect().top) <= GRIP) return { el: prev, id };
    }
    return null;
  };
  return (
    <div
      ref={ref}
      class={className}
      data-testid={testid}
      data-slot={slot}
      onPointerDown={(e) => {
        const hit = lineAt(e);
        if (!hit || e.button !== 0) return;
        const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
        drag.current = {
          ...hit,
          y: e.clientY,
          h: hit.el.getBoundingClientRect().height / zoom,
          zoom,
        };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        const box = e.currentTarget as HTMLElement;
        if (!d) {
          box.style.cursor = lineAt(e) ? "row-resize" : "";
          return;
        }
        const h = Math.max(80, d.h + (e.clientY - d.y) / d.zoom);
        d.el.style.flex = "none";
        d.el.style.maxHeight = "none";
        d.el.style.height = `${h}px`;
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        if (!d) return;
        const h = parseFloat(d.el.style.height);
        if (Number.isFinite(h))
          setSettings({ layout: withPaneHeight(getSettings().layout, d.id, h) });
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      }}
      onDblClick={(e) => {
        const hit = lineAt(e as unknown as PointerEvent);
        if (hit) setSettings({ layout: withPaneHeight(getSettings().layout, hit.id, null) });
      }}
    >
      {children}
      {seps.length > 0 && (
        <div class="pane-seps">
          {seps.map((sep) => (
            <div
              key={sep.id}
              class="pane-sep"
              role="separator"
              aria-orientation="horizontal"
              aria-label={t("pane.resize", "Resize {pane}", { pane: paneName(sep.id) })}
              aria-valuemin={PANE_HEIGHT.min}
              aria-valuemax={sep.max}
              aria-valuenow={Math.min(sep.max, Math.max(PANE_HEIGHT.min, sep.value))}
              tabIndex={0}
              data-testid={`pane-sep-${sep.id}`}
              style={{ top: `${sep.top}px` }}
              onKeyDown={(e) => resizeBy(sep, e)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** The panes of `slot` in layout order, without the note list and (for the left slot) the group tree the sidebar draws. */
export const panesIn = (layout: Layout, slot: PaneSlot): PaneId[] =>
  layout.slots[slot].filter((id) => id !== "notes" && !(slot === "left" && id === "groups"));

export const renderPanes = (ids: PaneId[]) => ids.map((id) => <PaneNode key={id} id={id} />);

// ---- commands: move a pane ----

const paneName = (id: PaneId): string =>
  id === "groups"
    ? t("pane.groups", "Groups")
    : id === "properties"
      ? t("pane.properties", "Properties")
      : id === "outline"
        ? t("pane.outline", "Outline")
        : id === "backlinks"
          ? t("pane.backlinks", "Backlinks")
          : t("pane.notes", "Notes");

const placeName = (slot: PaneSlot): string =>
  slot === "left"
    ? t("pane.place.left", "the left side")
    : slot === "right"
      ? t("pane.place.right", "the right side")
      : t("pane.place.bottom", "the bottom");

/** Moves a pane to a slot (a pane in its own window is brought back first). */
export function movePaneTo(id: PaneId, slot: PaneSlot): void {
  if (id === "groups" && isGroupsWindowOpen()) closeGroupsWindow();
  setSettings({ layout: movePane(getSettings().layout, id, slot) });
}

export const PANES_MENU = "panes";

export function registerPaneCommands(): void {
  registerMenu({ id: PANES_MENU, title: () => t("menu.panes", "Panes"), order: 36 });
  const items: string[] = [];
  for (const id of MOVABLE_PANES) {
    for (const slot of PANE_SLOTS) {
      const cmd = `pane.${id}.${slot}`;
      items.push(cmd);
      registerCommand({
        id: cmd,
        title: () =>
          t("cmd.pane.move", "Move {pane} to {place}", {
            pane: paneName(id),
            place: placeName(slot),
          }),
        run: () => movePaneTo(id, slot),
        enabled: () => {
          const l = getSettings().layout;
          return paneSlot(l, id) !== slot || l.windows.includes(id);
        },
      });
    }
  }
  for (const id of MOVABLE_PANES) {
    for (const [dir, delta] of [
      ["up", -1],
      ["down", 1],
    ] as const) {
      registerCommand({
        id: `pane.${id}.${dir}`,
        title: () =>
          dir === "up"
            ? t("cmd.pane.up", "Move {pane} up", { pane: paneName(id) })
            : t("cmd.pane.down", "Move {pane} down", { pane: paneName(id) }),
        run: () => void setSettings({ layout: reorderPane(getSettings().layout, id, delta) }),
        enabled: () => canReorderPane(getSettings().layout, id, delta),
      });
    }
    if (WINDOWABLE_PANES.includes(id) && id === "groups") {
      registerCommand({
        id: "pane.groups.window",
        title: () => t("cmd.pane.window", "Open {pane} in its own window", { pane: paneName(id) }),
        run: () => void openGroupsWindow(), // synchronous: a browser lets a click open a window only straight away
        enabled: groupsWindowAvailable,
      });
    }
  }
  const closers = {
    properties: [setPropertiesVisible, isPropertiesVisible],
    outline: [setOutlineVisible, isOutlineVisible],
    backlinks: [setBacklinksVisible, isBacklinksVisible],
  } as const;
  for (const [id, [set, isOn]] of Object.entries(closers) as [
    keyof typeof closers,
    (typeof closers)[keyof typeof closers],
  ][]) {
    registerCommand({
      id: `pane.${id}.close`,
      title: () => t("cmd.pane.close", "Close {pane}", { pane: paneName(id) }),
      run: () => set(false),
      enabled: isOn,
    });
  }
  registerCommand({
    id: "pane.reset",
    title: () => t("cmd.pane.reset", "Reset the panel layout"),
    run: () => {
      if (isGroupsWindowOpen()) closeGroupsWindow();
      setSettings({ layout: DEFAULT_LAYOUT });
    },
  });
  registerMenuItems(PANES_MENU, [...items, "pane.reset"]);
}
