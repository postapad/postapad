// The cat's context menus: on the cat, the bowl and the yarn, and (while a toy is out) anywhere in the app. They use
// the app's menu look (.menu-item buttons in a role="menu" popup) and its keys: arrows, Home/End, Enter, Esc.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CatArt, CatCoat, CatSize } from "@postapad/core";
import { CAT_ARTS, CAT_COATS, CAT_SIZES } from "@postapad/core";
import { setSettings } from "../settings/store";
import { t } from "../i18n";
import {
  callCatAction,
  feedAction,
  hideCatAction,
  openCatSettings,
  petAction,
  placeBowlAction,
  removeBowlAction,
  treatAction,
} from "./actions";
import { setCatEnabled, useCatArt, useCatCoat, useCatSize } from "./enabled";
import { canPlay, isTired } from "./pet";
import { usePet } from "./pet-store";
import { setToyMode, setYarn, showStatus, toggleToy, toggleYarn, useUi } from "./toys";

export type CatMenuKind = "cat" | "bowl" | "yarn" | "tool";
interface Open {
  kind: CatMenuKind;
  x: number;
  y: number;
}

let current: Open | null = null;
let opener: HTMLElement | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export const isCatMenuOpen = (): boolean => current !== null;
export function openCatMenu(kind: CatMenuKind, x: number, y: number, from?: HTMLElement): void {
  opener = from ?? (document.activeElement as HTMLElement | null);
  current = { kind, x, y };
  emit();
}
export function closeCatMenu(refocus = true): void {
  if (!current) return;
  current = null;
  const el = opener;
  opener = null;
  emit();
  if (refocus && el?.isConnected) el.focus();
}
const useOpen = (): Open | null => {
  const [v, setV] = useState(current);
  useEffect(() => {
    const fn = () => setV(current);
    subs.add(fn);
    fn();
    return () => void subs.delete(fn);
  }, []);
  return v;
};

/** Opens the cat menu from a contextmenu event (a pointer click, or the ContextMenu key which has no position). */
export function onCatContext(e: MouseEvent, kind: CatMenuKind): void {
  e.preventDefault();
  e.stopPropagation();
  if (isCatMenuOpen()) return;
  const el = e.currentTarget as HTMLElement;
  if (e.clientX === 0 && e.clientY === 0) {
    const r = el.getBoundingClientRect();
    openCatMenu(kind, r.left + r.width / 2, r.top, el);
  } else openCatMenu(kind, e.clientX, e.clientY, el);
}
/** The ContextMenu key and Shift+F10 on a focused element open its menu next to it. */
export function onCatMenuKey(e: KeyboardEvent, kind: CatMenuKind): void {
  if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
  e.preventDefault();
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  closeCatMenu(false);
  openCatMenu(kind, r.left + r.width / 2, r.top, el);
}

interface Item {
  id: string;
  label: string;
  run?: () => void;
  sub?: Item[];
  note?: string; // why it is unavailable (the item is then aria-disabled)
  checked?: boolean;
}

const toolName = (k: "wand" | "laser" | "yarn"): string =>
  k === "wand"
    ? t("cat.tray.wand", "Teaser wand")
    : k === "laser"
      ? t("cat.tray.laser", "Laser dot")
      : t("cat.tray.yarn", "Yarn ball");

const sizeName = (v: CatSize) =>
  v === "small"
    ? t("settings.catSize.small", "Small")
    : v === "large"
      ? t("settings.catSize.large", "Large")
      : t("settings.catSize.medium", "Medium");
const artName = (v: CatArt) =>
  v === "simple"
    ? t("settings.catArt.simple", "Simple")
    : t("settings.catArt.realistic", "Realistic");
const coatName = (v: CatCoat) =>
  v === "orange"
    ? t("settings.catCoat.orange", "Orange")
    : v === "black"
      ? t("settings.catCoat.black", "Black")
      : v === "white"
        ? t("settings.catCoat.white", "White")
        : v === "gray"
          ? t("settings.catCoat.gray", "Gray")
          : v === "calico"
            ? t("settings.catCoat.calico", "Calico")
            : t("settings.catCoat.tabby", "Tabby");

export function CatMenuHost() {
  const open = useOpen();
  const ui = useUi();
  const pet = usePet();
  const size = useCatSize();
  const art = useCatArt();
  const coat = useCatCoat();
  const [path, setPath] = useState<string[]>([]);
  const el = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const kind = open?.kind;

  useEffect(() => setPath([]), [open]);

  // Placed at the pointer, then moved back inside the window.
  useLayoutEffect(() => {
    if (!open || !el.current) return;
    const r = el.current.getBoundingClientRect();
    const left = Math.max(4, Math.min(open.x, globalThis.innerWidth - r.width - 4));
    const top = Math.max(
      4,
      Math.min(
        open.y - (open.kind === "cat" ? r.height : 0),
        globalThis.innerHeight - r.height - 4,
      ),
    );
    setPos({ left, top });
  }, [open, path.join("/")]);
  useEffect(() => {
    if (!open) setPos(null);
  }, [open]);

  const putAway = (k: "wand" | "laser" | "yarn"): Item => ({
    id: `away-${k}`,
    label: t("cat.menu.putAway", "Put away {tool}", { tool: toolName(k) }),
    run: () => (k === "yarn" ? setYarn(false) : setToyMode("off")),
  });
  const play = (k: "wand" | "laser" | "yarn"): Item => {
    const ok = canPlay(pet);
    return {
      id: `play-${k}`,
      label: toolName(k),
      ...(ok
        ? {
            run: () => (k === "yarn" ? toggleYarn() : toggleToy(k)),
          }
        : {
            note: isTired(pet)
              ? t("cat.menu.tired", "too tired")
              : t("cat.menu.stuffed", "too full"),
          }),
    };
  };
  const status: Item = { id: "status", label: t("cat.menu.status", "Cat status"), run: showStatus };

  let items: Item[] = [];
  if (kind === "tool") {
    const active: ("wand" | "laser" | "yarn")[] = [];
    if (ui.mode !== "off") active.push(ui.mode);
    if (ui.yarn) active.push("yarn");
    const others = (["wand", "laser", "yarn"] as const).filter((k) => !active.includes(k));
    items = [
      ...active.map(putAway),
      ...(others.length > 0
        ? [
            {
              id: "switch",
              label: t("cat.menu.switchTo", "Switch to"),
              sub: others.map((k) => ({
                ...play(k),
                label: toolName(k),
                ...(k !== "yarn" && ui.mode !== "off" && canPlay(pet)
                  ? { run: () => setToyMode(k) }
                  : {}),
              })),
            },
          ]
        : []),
      status,
    ];
  } else if (kind === "bowl") {
    items = [
      pet.bowl && !pet.bowl.food
        ? { id: "fill", label: t("cat.tray.feed", "Fill bowl"), run: feedAction }
        : {
            id: "fill",
            label: t("cat.tray.feed", "Fill bowl"),
            note: t("cat.menu.full", "already full"),
          },
      { id: "remove", label: t("cat.tray.removeBowl", "Remove bowl"), run: removeBowlAction },
    ];
  } else if (kind === "yarn") {
    items = [putAway("yarn")];
  } else if (kind === "cat") {
    const bowl: Item = !pet.bowl
      ? { id: "bowl", label: t("cat.tray.bowl", "Place bowl"), run: placeBowlAction }
      : !pet.bowl.food
        ? { id: "bowl", label: t("cat.tray.feed", "Fill bowl"), run: feedAction }
        : { id: "bowl", label: t("cat.tray.removeBowl", "Remove bowl"), run: removeBowlAction };
    items = [
      { id: "pet", label: t("cat.menu.pet", "Pet"), run: petAction },
      { id: "treat", label: t("cat.tray.treat", "Treat"), run: treatAction },
      bowl,
      {
        id: "play",
        label: t("cat.menu.play", "Play"),
        sub: [play("wand"), play("laser"), play("yarn")],
      },
      { id: "call", label: t("cat.menu.call", "Call here"), run: callCatAction },
      status,
      {
        id: "size",
        label: t("cat.menu.size", "Size"),
        sub: CAT_SIZES.map((v) => ({
          id: `size-${v}`,
          label: sizeName(v),
          checked: v === size,
          run: () => void setSettings({ catSize: v }),
        })),
      },
      {
        id: "look",
        label: t("cat.menu.look", "Look"),
        sub: CAT_ARTS.map((v) => ({
          id: `look-${v}`,
          label: artName(v),
          checked: v === art,
          run: () => void setSettings({ catArt: v }),
        })),
      },
      ...(art === "realistic"
        ? [
            {
              id: "coat",
              label: t("cat.menu.coat", "Coat"),
              sub: CAT_COATS.map((v) => ({
                id: `coat-${v}`,
                label: coatName(v),
                checked: v === coat,
                run: () => void setSettings({ catCoat: v }),
              })),
            },
          ]
        : []),
      { id: "hide", label: t("cat.menu.hide", "Hide cat for 1 hour"), run: hideCatAction },
      { id: "off", label: t("cat.menu.off", "Turn off cat"), run: () => setCatEnabled(false) },
      { id: "settings", label: t("cat.menu.settings", "Cat settings…"), run: openCatSettings },
    ];
  }

  // Walk down the open submenus.
  let level = items;
  for (const id of path) level = level.find((i) => i.id === id)?.sub ?? level;
  const inSub = path.length > 0;

  const focusables = (): HTMLElement[] => [
    ...(el.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
  ];
  // Focus: the first item when the menu opens, and again when a level changes.
  useEffect(() => {
    if (open && pos) focusables()[0]?.focus();
  }, [open === null, path.join("/"), pos === null]);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (!el.current?.contains(e.target as Node)) closeCatMenu(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCatMenu();
        return;
      }
      if (e.key === "Tab") {
        closeCatMenu();
        return;
      }
      const list = focusables();
      if (list.length === 0) return;
      const at = list.indexOf(document.activeElement as HTMLElement);
      let to: number;
      if (e.key === "ArrowDown") to = at < 0 ? 0 : (at + 1) % list.length;
      else if (e.key === "ArrowUp") to = at <= 0 ? list.length - 1 : at - 1;
      else if (e.key === "Home") to = 0;
      else if (e.key === "End") to = list.length - 1;
      else if (e.key === "ArrowRight" && document.activeElement?.getAttribute("aria-haspopup")) {
        e.preventDefault();
        (document.activeElement as HTMLElement).click();
        return;
      } else if (e.key === "ArrowLeft" && inSub) {
        e.preventDefault();
        setPath((p) => p.slice(0, -1));
        return;
      } else return;
      e.preventDefault();
      list[to]!.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [open, inSub]);

  if (!open || level.length === 0) return null;
  return (
    <div
      ref={el}
      class="cat-menu"
      role="menu"
      data-testid="cat-menu"
      aria-label={t("cat.menu.label", "Cat menu")}
      style={{
        left: `${pos?.left ?? open.x}px`,
        top: `${pos?.top ?? open.y}px`,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {inSub && (
        <button
          type="button"
          role="menuitem"
          class="menu-item"
          onClick={() => setPath((p) => p.slice(0, -1))}
        >
          <span class="menu-label">{"◂ " + t("cat.menu.back", "Back")}</span>
        </button>
      )}
      {level.map((it) => (
        <button
          key={it.id}
          type="button"
          role={it.checked !== undefined ? "menuitemradio" : "menuitem"}
          aria-checked={it.checked}
          aria-haspopup={it.sub ? "menu" : undefined}
          aria-disabled={it.note ? "true" : undefined}
          class="menu-item"
          data-testid={`cat-menu-${it.id}`}
          title={it.note}
          onClick={() => {
            if (it.note) return;
            if (it.sub) {
              setPath((p) => [...p, it.id]);
              return;
            }
            closeCatMenu();
            it.run?.();
          }}
        >
          {it.checked !== undefined && <span class="menu-check">{it.checked ? "✓" : ""}</span>}
          <span class="menu-label">{it.label}</span>
          {it.note && <span class="cat-menu-note">{it.note}</span>}
          {it.sub && <span aria-hidden="true">▸</span>}
        </button>
      ))}
    </div>
  );
}
