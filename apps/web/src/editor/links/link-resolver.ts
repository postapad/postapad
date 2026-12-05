// How the editor learns what a note link points at. The editor never imports the notes store: the app installs a
// resolver once (see app-links.ts) and the decorations ask it while they are built.
import type { LinkState, NoteLinkTarget } from "@postapad/core";

export type LinkResolver = ((target: NoteLinkTarget) => LinkState) & {
  /** The current title of the note an id link points at, for a link with no text; null when there is none to show. */
  title?: (target: NoteLinkTarget) => string | null;
};

let current: LinkResolver | undefined;

/** Install (or remove) the resolver the link chips use. */
export function setLinkResolver(fn: LinkResolver | undefined): void {
  current = fn;
}

export const getLinkResolver = (): LinkResolver | undefined => current;
