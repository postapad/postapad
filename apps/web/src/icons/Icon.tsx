// Inline stroke icon set: 24 x 24 grid, stroke-only paths, colour from currentColor (no icon font, no CDN, no innerHTML).
const PATHS = {
  plus: "M12 5v14 M5 12h14",
  search: "M10.5 4.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13z M15.5 15.5L20 20",
  trash: "M4 7h16 M9.5 7V4.5h5V7 M6.5 7l1 13h9l1-13",
  settings:
    "M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6z M12 2.5v3 M12 18.5v3 M2.5 12h3 M18.5 12h3 M5.3 5.3l2.1 2.1 M16.6 16.6l2.1 2.1 M5.3 18.7l2.1-2.1 M16.6 7.4l2.1-2.1",
  archive: "M3.5 5.5h17v3h-17z M5 8.5v10h14v-10 M9.5 12.5h5",
  pin: "M9 4h6l-1 6 3 3H7l3-3z M12 13v7",
  label: "M3.5 12.2V5.5a1 1 0 0 1 1-1h6.7l9.3 9.3-7.7 7.7z M7.5 8.5h.01",
  restore: "M4 12a8 8 0 1 0 2.6-5.9 M4 4v4.5h4.5",
  check: "M5 12.5l4.5 4.5L19 7.5",
  close: "M6 6l12 12 M18 6L6 18",
  chevron: "M9 6l6 6-6 6",
  palette:
    "M12 3.5a8.5 8.5 0 1 0 0 17c1.4 0 2-.9 2-1.8 0-1.4-1.2-1.6-1.2-2.7 0-.9.7-1.5 1.7-1.5H17a3.5 3.5 0 0 0 3.5-3.5C20.5 6.6 16.8 3.5 12 3.5z M7.5 11h.01 M9.5 7.5h.01 M14.5 7.5h.01",
  paperclip: "M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10 17.5a2 2 0 0 1-3-3l7.5-7.5",
  pencil: "M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z M14.5 6.5l3 3",
  board: "M4.5 4.5h15v10.5l-4.5 4.5h-10.5z M15 19.5v-4.5h4.5 M8 9h8 M8 12.5h5",
  calendar: "M4.5 6.5h15v13h-15z M4.5 10.5h15 M8.5 4v4 M15.5 4v4",
  folder: "M3.5 6.5a1 1 0 0 1 1-1h5l2 2h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z",
  menu: "M4 7h16 M4 12h16 M4 17h16",
  download: "M12 4v11 M7.5 10.5L12 15l4.5-4.5 M5 19.5h14",
} as const;

export type IconName = keyof typeof PATHS;
export type IconSize = "sm" | "md" | "lg";

export function Icon({
  name,
  size = "md",
  class: cls,
}: {
  name: IconName;
  size?: IconSize;
  class?: string;
}) {
  const classes = ["icon", `icon--${size}`, cls].filter(Boolean).join(" ");
  return (
    <svg class={classes} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-icon={name}>
      <path d={PATHS[name]} />
    </svg>
  );
}
