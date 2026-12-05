// Startup recovery of text that a previous session did not finish saving (the synchronous
// `postapad:pending:<id>` mirror of the SaveScheduler), and the "save as a copy" helper used whenever two
// versions of a note cannot be merged. Nothing here ever drops text: a version that cannot be restored in
// place becomes a new note, and a failing entry stays in the mirror for the next start.
import {
  StorageError,
  createNoteText,
  displayTitle,
  formatDateTime,
  parseNote,
  splitNoteSource,
  ulid,
  type NoteRecord,
  type StorageBackend,
  type Ulid,
} from "@postapad/core";
import { recoverPending, type PendingEntry, type PendingStorage } from "../storage/save-scheduler";

/** Title of a recovered copy: the original title, marked. Stored data, so not translated. */
export function copyTitle(sourceText: string): string {
  const title = displayTitle(parseNote(sourceText)).normalize("NFC");
  return `Recovered: ${Array.from(title).slice(0, 80).join("")}`;
}

/**
 * The text of a new note holding `body`. The frontmatter uses the body's own line ending (the first one in it),
 * so a CRLF body does not get an LF frontmatter: the copy keeps one line ending throughout, as the body had.
 */
export function copyText(id: Ulid, body: string, title: string, now: string): string {
  const head = createNoteText({ id, created: now, updated: now, title }, "");
  const m = /\r\n|\r|\n/.exec(body);
  const eol = m ? m[0] : "\n";
  return (eol === "\n" ? head : head.replace(/\n/g, eol)) + body;
}

/** Stores `body` as a new note (new id) and returns its id. */
export async function createCopy(
  backend: StorageBackend,
  body: string,
  title: string,
): Promise<string> {
  const now = formatDateTime();
  const id = ulid();
  const text = copyText(id, body, title, now);
  const sum = await backend.create(text);
  return sum.id;
}

export interface RecoveryResult {
  /** Notes whose text was restored in place. */
  restored: number;
  /** Texts saved as new notes because the stored note changed since (or is gone or in the trash). */
  copies: number;
  /** Entries that could not be processed; still in the mirror. */
  failed: number;
}

/** Reads and write attempts per entry before its text is saved as a copy instead. */
const RECOVERY_ATTEMPTS = 3;

/**
 * True when the stored note is provably the version the pending text was based on, so writing the text over it
 * loses nothing: either it still has the base rev (the pending text is simply newer), or it holds exactly the
 * text the leaving page was writing (its own write landed late, after this entry was recorded). Revs, not
 * clocks: a timestamp comparison could let older text overwrite a newer version (clock changes,
 * same-millisecond writes, other devices). An entry without either record is never written in place.
 */
function isOwnBase(entry: PendingEntry, rec: NoteRecord): boolean {
  if (entry.base !== undefined && rec.rev === entry.base) return true;
  return entry.writing !== undefined && rec.text === entry.writing;
}

export async function recoverNotes(
  backend: StorageBackend,
  storage?: PendingStorage | null,
): Promise<RecoveryResult> {
  const result: RecoveryResult = { restored: 0, copies: 0, failed: 0 };
  const run = recoverPending(async (entry) => {
    // A write of the page that left the entry can still land while this runs (no change event reaches this
    // tab for it): a conflict means "read again and decide again", a bounded number of times.
    for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt++) {
      let rec;
      try {
        rec = await backend.read(entry.id);
      } catch (err) {
        if (!(err instanceof StorageError && err.code === "not-found")) throw err;
        // The note is gone (it was purged; the app stores a note before it can be edited). The text becomes a
        // new, marked note, as when it is saved from the open editor: a permanently deleted id is never brought
        // back.
        break;
      }
      if (rec.text === entry.text) return; // the write had succeeded; only the mirror was left
      // The leaving page's write landed with a newer frontmatter (it sets `updated` when an edit session ends,
      // after the mirror recorded the text): the stored body is the pending body, so nothing is left to restore.
      if (splitNoteSource(rec.text).body === splitNoteSource(entry.text).body) return;
      if (rec.trashedAt !== null || !isOwnBase(entry, rec)) break;
      try {
        await backend.write(entry.id, entry.text, { expectedRev: rec.rev });
        result.restored++;
        return;
      } catch (err) {
        if (!(err instanceof StorageError && (err.code === "conflict" || err.code === "trashed")))
          throw err;
      }
    }
    await createCopy(backend, splitNoteSource(entry.text).body, copyTitle(entry.text));
    result.copies++;
  }, storage);
  const r = await run;
  result.failed = r.failed.length;
  return result;
}
