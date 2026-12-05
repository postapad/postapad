// Sidebar group section. In the main list: every group with its note count; each has a context menu
// (right-click, the Menu key, Shift+F10 or the "..." button) with "Delete group", which asks first and moves
// the notes to the trash. In the trash: groups that were deleted together, with "Restore group".
import type { GroupPath } from "@postapad/core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { canWrite, getBackend, restoreGroup, trashGroup } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { groupRows, trashedGroups, type GroupRow, type TrashedGroup } from "./groups";
import "./sidebar.css";

interface Data {
  rows: GroupRow[];
  trashed: TrashedGroup[];
}

/** Reads the groups again after the note list changed (debounced; the notes themselves are not read). */
function useGroupData(revision: number, ready: boolean): Data {
  const [data, setData] = useState<Data>({ rows: [], trashed: [] });
  useEffect(() => {
    if (!ready) return;
    let stale = false;
    const timer = setTimeout(() => {
      void (async () => {
        const b = getBackend();
        const groups = await b.listGroups();
        const rows = groups.length === 0 ? [] : groupRows(groups, await b.list());
        const trashed = trashedGroups(await b.list({ in: "trash" }));
        if (!stale) setData({ rows, trashed });
      })().catch((err) => console.warn("could not read the groups", err));
    }, 100);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [revision, ready]);
  return data;
}

function ConfirmDelete({
  group,
  onCancel,
  onConfirm,
}: {
  group: GroupRow | null;
  onCancel: () => void;
  onConfirm: (g: GroupRow) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const shown = useRef<GroupRow | null>(null);
  if (group) shown.current = group;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (group && !el.open) el.showModal();
    if (!group && el.open) el.close();
  }, [group]);
  const g = shown.current;
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="group-delete-dialog"
      aria-labelledby="group-delete-title"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      {g && (
        <div class="dialog-body">
          <h2 id="group-delete-title">{t("group.delete.title", "Delete group?")}</h2>
          <p>
            {g.count === 0
              ? t("group.delete.textEmpty", "The group {name} is empty and will be removed.", {
                  name: g.path,
                })
              : g.count === 1
                ? t(
                    "group.delete.textOne",
                    "The group {name} and its 1 note will be removed. The note goes to the Trash; you can restore it from there.",
                    { name: g.path },
                  )
                : t(
                    "group.delete.textMany",
                    "The group {name} and its {count} notes will be removed. The notes go to the Trash; you can restore them from there.",
                    { name: g.path, count: g.count },
                  )}
          </p>
          <div class="dialog-actions group-dialog-actions">
            <button type="button" autofocus data-testid="group-delete-cancel" onClick={onCancel}>
              {t("dialog.cancel", "Cancel")}
            </button>
            <button type="button" data-testid="group-delete-confirm" onClick={() => onConfirm(g)}>
              {t("group.delete.confirm", "Delete group")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

function GroupItem({
  g,
  onDelete,
}: {
  g: GroupRow;
  onDelete: (g: GroupRow, opener: HTMLElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const menuItem = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const li = useRef<HTMLLIElement>(null);
  const writable = canWrite();

  useEffect(() => {
    if (!open) return;
    menuItem.current?.focus();
    const away = (e: Event) => {
      if (!li.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const show = (from: HTMLElement | null) => {
    opener.current = from;
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    opener.current?.focus();
  };
  return (
    <li
      ref={li}
      class="group-row"
      data-testid="group-row"
      data-path={g.path}
      style={{ paddingLeft: `calc(var(--space-2) + ${g.depth} * 1em)` }}
      onKeyDown={(e) => {
        if (e.isComposing) return;
        if (e.key === "Escape" && open) {
          e.preventDefault();
          close();
        } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
          e.preventDefault();
          show((li.current?.querySelector(".group-name") as HTMLElement | null) ?? null);
        }
      }}
    >
      <span
        class="group-name"
        tabIndex={0}
        data-testid="group-name"
        onContextMenu={(e) => {
          e.preventDefault();
          show(e.currentTarget as HTMLElement);
        }}
      >
        <span class="group-label">{g.name}</span>
        <span class="group-count">{g.count}</span>
      </span>
      <button
        type="button"
        class="btn btn--ghost btn--icon btn--sm group-more"
        data-testid="group-menu-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("group.menu", "Actions for group {name}", { name: g.path })}
        title={t("group.menu", "Actions for group {name}", { name: g.path })}
        onClick={(e) => (open ? close() : show(e.currentTarget as HTMLElement))}
      >
        {"…"}
      </button>
      {open && (
        <div class="menu-pop group-menu" role="menu" data-testid="group-menu">
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="group-delete"
            ref={menuItem}
            aria-disabled={!writable}
            onClick={() => {
              setOpen(false);
              if (writable) onDelete(g, opener.current);
            }}
          >
            <span class="menu-label">{t("group.delete", "Delete group")}</span>
          </button>
        </div>
      )}
    </li>
  );
}

export function GroupList({ view }: { view: "notes" | "archive" | "trash" }) {
  useLang();
  const st = useNotes();
  const { rows, trashed } = useGroupData(st.revision, st.ready);
  const [confirm, setConfirm] = useState<GroupRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const writable = canWrite();

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (err) {
      console.warn("group action failed", err);
      setError(t("group.error", "The group could not be changed. Nothing was lost."));
    }
  };

  if (view === "archive") return null;
  if (view === "trash") {
    if (trashed.length === 0) return null;
    return (
      <section class="group-section" aria-label={t("group.trash.title", "Deleted groups")}>
        <h2 class="group-heading">{t("group.trash.title", "Deleted groups")}</h2>
        <ul class="group-list" data-testid="trashed-group-list">
          {trashed.map((g) => (
            <li class="group-row" key={`${g.trashedAt}|${g.path}`} data-testid="trashed-group-row">
              <span class="group-name">
                <span class="group-label">{g.path}</span>
                <span class="group-count">{g.count}</span>
              </span>
              <button
                type="button"
                class="group-restore"
                data-testid="group-restore"
                aria-disabled={!writable}
                aria-label={t("group.restore.label", "Restore group {name}", { name: g.path })}
                onClick={() => {
                  if (writable) void run(() => restoreGroup(g.path, g.trashedAt));
                }}
              >
                {t("group.restore", "Restore group")}
              </button>
            </li>
          ))}
        </ul>
        {error && (
          <p class="sidebar-status" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }
  if (rows.length === 0) return null;
  return (
    <section class="group-section" aria-label={t("group.title", "Groups")}>
      <h2 class="group-heading">{t("group.title", "Groups")}</h2>
      <ul class="group-list" data-testid="group-list">
        {rows.map((g) => (
          <GroupItem
            key={g.path}
            g={g}
            onDelete={(row, opener) => {
              openerRef.current = opener;
              setConfirm(row);
            }}
          />
        ))}
      </ul>
      {error && (
        <p class="sidebar-status" role="alert">
          {error}
        </p>
      )}
      <ConfirmDelete
        group={confirm}
        onCancel={() => {
          setConfirm(null);
          openerRef.current?.focus();
        }}
        onConfirm={(g: GroupRow) => {
          setConfirm(null);
          void run(() => trashGroup(g.path as GroupPath));
        }}
      />
    </section>
  );
}
