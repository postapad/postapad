// Inline stroke icon set: 24 x 24 grid, stroke-only paths, colour from currentColor (no icon font, no CDN, no innerHTML).
const PATHS = {
  plus: "M12 5v14 M5 12h14",
  more: "M5 12h.01 M12 12h.01 M19 12h.01",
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
  panelBottom: "M4.5 5.5h15v13h-15z M4.5 14h15",
  panelRight: "M4.5 5.5h15v13h-15z M14 5.5v13",
  bold: "M7 5h6a3.5 3.5 0 0 1 0 7H7z M7 12h7a3.5 3.5 0 0 1 0 7H7z",
  italic: "M10 5h7 M7 19h7 M14.5 5L9.5 19",
  strike:
    "M4.5 12h15 M16.5 7.5C16 6 14.5 5 12 5c-2.5 0-4 1.2-4 3 0 1.2.6 2 2 2.6 M8 16.5C8.5 18 10 19 12.5 19c2.5 0 4-1.2 4-3 0-1-.4-1.7-1.5-2.3",
  code: "M8.5 7L3.5 12l5 5 M15.5 7l5 5-5 5",
  heading: "M6 5v14 M18 5v14 M6 12h12",
  bullet: "M9 6.5h11 M9 12h11 M9 17.5h11 M4.5 6.5h.01 M4.5 12h.01 M4.5 17.5h.01",
  numbered: "M10 6.5h10 M10 12h10 M10 17.5h10 M4 5.5l1.5-1v5 M4 14.5h3l-3 4h3",
  task: "M4.5 4.5h15v15h-15z M8.5 12.5l2.5 2.5 4.5-5",
  quote: "M9 7H5.5v5H9c0 3-1 4-3.5 4.5 M18.5 7H15v5h3.5c0 3-1 4-3.5 4.5",
  link: "M10 14a4 4 0 0 0 5.7 0l3.3-3.3a4 4 0 0 0-5.7-5.7l-1.2 1.2 M14 10a4 4 0 0 0-5.7 0l-3.3 3.3a4 4 0 0 0 5.7 5.7l1.2-1.2",
  notelink: "M6.5 5H3v14h3.5 M17.5 5H21v14h-3.5 M11 5H9v14h2 M13 5h2v14h-2",
  overview: "M6 3.5h9l3.5 3.5v13.5h-12.5z M14.5 3.5v4h4 M9 12h6 M9 15.5h6",
  inlineNote: "M4.5 4.5h15 M4.5 19.5h15 M7 8h10v8H7z M9.5 11h5 M9.5 13.5h3",
  start: "M6 20V4 M6 5h11l-2.5 3.5L17 12H6",
  back: "M19 12H5 M11 6l-6 6 6 6",
  popout: "M13.5 4.5h6v6 M19.5 4.5l-8 8 M17.5 14v5.5h-13v-13h5.5",
  grip: "M9 6h.01 M15 6h.01 M9 12h.01 M15 12h.01 M9 18h.01 M15 18h.01",
  sortName: "M4 17l3-9 3 9 M5.2 14h3.6 M14 8h6l-6 8h6",
  clock: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16z M12 8v4.5l3 1.5",
  arrowUp: "M12 19V5 M6 11l6-6 6 6",
  arrowDown: "M12 5v14 M6 13l6 6 6-6",
  collapseAll: "M7 4.5l5 5 5-5 M7 19.5l5-5 5 5",
  expandAll: "M7 9.5l5-5 5 5 M7 14.5l5 5 5-5",
  plugin:
    "M9 4.5h6v3.5a1.5 1.5 0 0 0 3 0V4.5h2.5V10h-2.5a1.5 1.5 0 0 0 0 3h2.5v6.5H4.5V13H8a1.5 1.5 0 0 0 0-3H4.5V4.5z",
  list: "M8 6.5h12 M8 12h12 M8 17.5h12 M4 6.5h1 M4 12h1 M4 17.5h1",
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

/** The small calendar used wherever a due date is shown (date chips, due badges, Due and Calendar rows). */
export function DateIcon({ class: cls }: { class?: string }) {
  return <Icon name="calendar" size="sm" class={cls} />;
}

/** The same icon as a plain DOM element, for CodeMirror widgets (no innerHTML). */
export function createIconElement(name: IconName, size: IconSize = "sm"): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", `icon icon--${size}`);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("data-icon", name);
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", PATHS[name]);
  svg.appendChild(path);
  return svg;
}
