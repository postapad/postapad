// Red links: a link to a note that does not exist yet. "Create note" makes the note with that title; the link text
// itself is never written (a title link starts to resolve by itself). One creation per title at a time, so a double
// click makes one note (an in-flight set keyed by the title key, released when the promise settles).
import { createNote, getEntry, openNote, selectedId, type CreateNoteOptions } from "./store";
import { normalizeForSearch } from "./model";
import { resolveLink } from "./backlinks";

const inFlight = new Map<string, Promise<string>>();

/** The group of the open note: new notes made from its links start in the same group. */
export const groupOfOpenNote = (): string => {
  const id = selectedId();
  return (id ? getEntry(id)?.group : undefined) ?? "";
};

/**
 * The id of the note titled `title`: the one that already exists, or a new note with that title (empty body) in
 * `opts.group`. With `opts.open` (default) the note is shown.
 */
export function createNoteForTitle(title: string, opts: CreateNoteOptions = {}): Promise<string> {
  const name = title.trim();
  const key = normalizeForSearch(name);
  const running = inFlight.get(key);
  if (running) return running;
  const p = (async (): Promise<string> => {
    const found = resolveLink({ kind: "title", title: name });
    const existing = found.state === "ok" ? found.keys[0] : undefined;
    if (existing) {
      if (opts.open !== false) await openNote(existing);
      return existing;
    }
    return createNote("", { ...opts, title: name });
  })();
  inFlight.set(key, p);
  const release = () => void inFlight.delete(key);
  p.then(release, release);
  return p;
}
