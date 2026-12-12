// The file chip: how an attachment that is not shown as text appears in a note (small box with a type badge, the
// name and the size). Double-click, Enter or Space, and the "Open" menu item open the viewer window; "Save as…" saves
// the file. DOM APIs only (createElement / textContent, never innerHTML); nothing here reads the file's bytes
// until the user asks to save it.
import type { StorageBackend } from "@postapad/core";
import { t } from "../i18n";
import { setIoState } from "../io/state";
import { openAttachmentViewer } from "../viewer/open";
import { saveAs } from "../viewer/save";
import { badgeLabel, formatSize, kindOf } from "./kinds";
import "./attachments.css";

export interface ChipFile {
  readonly noteId: string;
  /** The stored attachment name. */
  readonly name: string;
  readonly size: number;
}

export interface ChipHost {
  backend(): StorageBackend | null;
}

let openMenu: { el: HTMLElement; close: () => void } | null = null;

/** Closes the chip menu that is open, if any. */
export function closeChipMenu(): void {
  openMenu?.close();
}

/** Opens the viewer for a file; tells the user when the browser blocked the window. */
export function openFile(f: ChipFile): void {
  if (!openAttachmentViewer({ noteId: f.noteId, name: f.name })) {
    setIoState({
      error: t(
        "attach.popupBlocked",
        "The browser blocked the window. Allow pop-ups for this app.",
      ),
    });
  }
}

async function saveFile(f: ChipFile, host: ChipHost): Promise<void> {
  const backend = host.backend();
  if (!backend) return;
  try {
    const bytes = await backend.getBlob(f.noteId, f.name);
    await saveAs(f.name, bytes);
  } catch (err) {
    console.warn("attachment: could not save the file", err);
    setIoState({ error: t("attach.saveFailed", "The file could not be saved.") });
  }
}

function showMenu(
  doc: Document,
  anchor: HTMLElement,
  at: { x: number; y: number },
  items: [string, () => void][],
): void {
  closeChipMenu();
  const menu = doc.createElement("div");
  menu.className = "att-menu";
  menu.setAttribute("role", "menu");
  menu.dataset.testid = "attachment-menu";
  const buttons: HTMLButtonElement[] = [];
  const close = (): void => {
    if (openMenu?.el === menu) openMenu = null;
    doc.removeEventListener("pointerdown", outside, true);
    menu.remove();
    anchor.focus({ preventScroll: true });
  };
  const outside = (e: Event): void => {
    if (!menu.contains(e.target as Node)) close();
  };
  for (const [label, run] of items) {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "att-menu-item";
    b.setAttribute("role", "menuitem");
    b.textContent = label;
    b.addEventListener("click", () => {
      close();
      run();
    });
    buttons.push(b);
    menu.append(b);
  }
  menu.addEventListener("keydown", (e) => {
    const i = buttons.indexOf(doc.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = buttons.length;
      buttons[(i + (e.key === "ArrowDown" ? 1 : n - 1)) % n]?.focus();
    } else if (e.key === "Tab") {
      close();
    }
  });
  menu.style.left = `${Math.max(0, at.x)}px`;
  menu.style.top = `${Math.max(0, at.y)}px`;
  doc.body.append(menu);
  doc.addEventListener("pointerdown", outside, true);
  openMenu = { el: menu, close };
  buttons[0]?.focus();
}

/** Builds the chip for `file`; returns its element and a cleanup. */
export function createChip(
  doc: Document,
  file: ChipFile,
  host: ChipHost,
): { el: HTMLElement; destroy: () => void } {
  const el = doc.createElement("div");
  el.className = "att-chip";
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.dataset.testid = "attachment-chip";
  el.dataset.kind = kindOf(file.name);
  el.dataset.name = file.name;
  const size = formatSize(file.size);
  el.setAttribute(
    "aria-label",
    t("attach.chipLabel", "{name}, {size}. Press Enter to open.", { name: file.name, size }),
  );
  el.title = t("attach.chipHint", "Double-click to open");

  const badge = doc.createElement("span");
  badge.className = "att-badge";
  badge.setAttribute("aria-hidden", "true");
  badge.textContent = badgeLabel(file.name);
  const name = doc.createElement("span");
  name.className = "att-name";
  name.textContent = file.name;
  const sizeEl = doc.createElement("span");
  sizeEl.className = "att-size";
  sizeEl.textContent = size;
  el.append(badge, name, sizeEl);

  const open = (): void => openFile(file);
  const menuItems = (): [string, () => void][] => [
    [t("attach.open", "Open"), open],
    [t("attach.saveAs", "Save as…"), () => void saveFile(file, host)],
  ];
  el.addEventListener("dblclick", (e) => {
    e.preventDefault();
    open();
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open();
    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      showMenu(doc, el, { x: r.left, y: r.bottom }, menuItems());
    }
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation(); // the chip's menu only: the editor's text menu must not open as well
    showMenu(doc, el, { x: e.clientX, y: e.clientY }, menuItems());
  });
  return { el, destroy: closeChipMenu };
}
