// Whether this page is the sidebar's own window (`?view=pane&pane=notes`). There the sidebar is a navigator: a note
// picked in it opens in the main window, and nothing here shrinks or widens this window. Kept in a module of its own,
// so the sidebar, the note menu and the commands can ask without importing the window's start code.

let sidebarWindow = false;

/** Called once by the sidebar window's start, before anything renders. */
export function markSidebarWindow(): void {
  sidebarWindow = true;
}

export const isSidebarWindow = (): boolean => sidebarWindow;

/**
 * The main window's sidebar toggle while the sidebar is in its own window: brings that window forward and returns
 * true. Set by windows/sidebar-host.ts (a hook, so the commands do not import the note store at start).
 */
let toggleElsewhere: () => boolean = () => false;
export function setSidebarToggleElsewhere(fn: () => boolean): void {
  toggleElsewhere = fn;
}
export const sidebarToggleElsewhere = (): boolean => toggleElsewhere();
