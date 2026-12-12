// The choices of the two sort controls: the notes inside a group (the tree) and the flat note list.
import type { GroupNoteSort, NoteSort } from "@postapad/core";
import { t } from "../i18n";
import type { SortOption } from "./SortControl";

/** Group sort <-> (key, direction): `manual` has none. */
export function splitGroupSort(s: GroupNoteSort): { key: string; desc: boolean } {
  if (s === "manual") return { key: "manual", desc: false };
  const [key, dir] = s.split("-") as [string, string];
  return { key, desc: dir === "desc" };
}

export function joinGroupSort(key: string, desc: boolean): GroupNoteSort {
  if (key === "manual") return "manual";
  if (key === "title") return desc ? "title-desc" : "title-asc";
  if (key === "modified") return desc ? "modified-desc" : "modified-asc";
  return desc ? "created-desc" : "created-asc";
}

/** The direction a flat-list sort has before the user flips it: dates newest first, titles A to Z, due soonest first. */
export const naturalDesc = (s: NoteSort): boolean => s === "modified" || s === "created";

export const groupSortOptions = (): SortOption[] => [
  {
    key: "manual",
    icon: "grip",
    label: t("sort.manual", "Manual order (drag notes)"),
    asc: t("sort.manual", "Manual order (drag notes)"),
    desc: t("sort.manual", "Manual order (drag notes)"),
    directional: false,
    startDesc: false,
  },
  ...commonOptions(),
];

export const listSortOptions = (): SortOption[] => [
  ...commonOptions(),
  {
    key: "due",
    icon: "start",
    label: t("sort.due", "Due date"),
    asc: t("sort.due.asc", "Due date, soonest first"),
    desc: t("sort.due.desc", "Due date, latest first"),
    directional: true,
    startDesc: false,
  },
];

function commonOptions(): SortOption[] {
  return [
    {
      key: "title",
      icon: "sortName",
      label: t("sort.title", "Name"),
      asc: t("sort.title.asc", "Name, A to Z"),
      desc: t("sort.title.desc", "Name, Z to A"),
      directional: true,
      startDesc: false,
    },
    {
      key: "modified",
      icon: "clock",
      label: t("sort.modified", "Modified"),
      asc: t("sort.modified.asc", "Modified, oldest first"),
      desc: t("sort.modified.desc", "Modified, newest first"),
      directional: true,
      startDesc: true,
    },
    {
      key: "created",
      icon: "calendar",
      label: t("sort.created", "Created"),
      asc: t("sort.created.asc", "Created, oldest first"),
      desc: t("sort.created.desc", "Created, newest first"),
      directional: true,
      startDesc: true,
    },
  ];
}
