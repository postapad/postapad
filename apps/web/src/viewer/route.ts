// The address of the attachment viewer window: the app's own page with `?view=attachment&note=<id>&name=<file>`.
// DOM-free so it can be unit-tested. The viewer reads the attachment itself from storage; nothing but the note id
// and the attachment name travels in the address, and both are checked before use.
import { isValidAttachmentName } from "@postapad/core";
import { activeProfileId, isDefaultProfile } from "../profiles/active";

export interface ViewerTarget {
  readonly noteId: string;
  readonly name: string;
}

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;

/** The target of a viewer address (`location.search`), or null when it is not one or a value is not valid. */
export function parseViewerSearch(search: string): ViewerTarget | null {
  const p = new URLSearchParams(search);
  if (p.get("view") !== "attachment") return null;
  const noteId = p.get("note");
  const name = p.get("name");
  if (noteId === null || name === null) return null;
  if (!ULID.test(noteId) || !isValidAttachmentName(name)) return null;
  return { noteId: noteId.toUpperCase(), name };
}

/** Whether the address asks for the viewer (even with a bad target, which the viewer then reports). */
export const isViewerSearch = (search: string): boolean =>
  new URLSearchParams(search).get("view") === "attachment";

/** The viewer address for an attachment, relative to the app's base address `base`. */
export function viewerUrl(base: string, target: ViewerTarget): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  u.searchParams.set("view", "attachment");
  u.searchParams.set("note", target.noteId);
  u.searchParams.set("name", target.name);
  if (!isDefaultProfile()) u.searchParams.set("profile", activeProfileId());
  return u.toString();
}
