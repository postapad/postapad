// A valid manifest to start from in tests.

export const HASH = `sha256-${"A".repeat(43)}=`;

export function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: "kanban-test",
    name: { en: "Kanban", ko: "칸반" },
    description: { en: "Board of labels, checkboxes or a note key" },
    version: "1.0.0",
    api: "1.0",
    publisher: "Example",
    license: "MIT",
    main: "main.js",
    permissions: ["notes.read", "items.write", "storage"],
    net: [],
    contributes: {
      views: [{ id: "board", title: { en: "Kanban", ko: "칸반" }, placement: ["side", "pane"] }],
      commands: [{ id: "kanban.newBoard", title: { en: "New board" }, menu: "view" }],
      importers: [],
      exporters: [],
      slots: [],
      skills: [],
    },
    files: { "main.js": HASH, "assets/icon.svg": HASH },
    ...overrides,
  };
}

export const NOTE_A = "01HZZZZZZZZZZZZZZZZZZZZZZA";
export const NOTE_B = "01HZZZZZZZZZZZZZZZZZZZZZZB";
