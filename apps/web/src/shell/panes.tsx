// The movable panes of the main window: the group tree and the three detail panels. Each sits in one slot of the
// layout (left under the note list, right dock, bottom under the editor) or, for the group tree, in a window of its
// own. The default layout is today's shell. A narrow window ignores the placements (its sidebar and dock are
// overlays). Stacked panes can be resized by dragging the line between two of them; the height is remembered.
import {
  DEFAULT_LAYOUT,
  MOVABLE_PANES,
  PANE_SLOTS,
  movePane,
  paneSlot,
  withPaneHeight,
  type Layout,
  type PaneId,
  type PaneSlot,
} from "@postapad/core";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { t, useLang } from "../i18n";
import { useNotes } from "../notes/useNotes";
import { BacklinksPanel } from "../panels/backlinks";
import { OutlinePanel } from "../panels/outline";
import { PropertiesPanel } from "../properties";
import { getSettings, setSettings } from "../settings";
import { GroupList } from "../sidebar/GroupList";
import { closeGroupsWindow, isGroupsWindowOpen } from "../sidebar/groups-host";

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
  const drag = useRef<{ el: HTMLElement; id: PaneId; y: number; h: number; zoom: number } | null>(
    null,
  );
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    applySizes(box, layout);
    const mo = new MutationObserver(() => applySizes(box, getSettings().layout));
    mo.observe(box, { childList: true });
    return () => mo.disconnect();
  });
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
