// Startup recovery of text that a previous session did not finish saving (the synchronous
// `postapad:pending:<id>` mirror of the SaveScheduler), and the "save as a copy" helper used whenever two
// versions of a note cannot be merged. Nothing here ever drops text: a version that cannot be restored in
// place becomes a new note, and a failing entry stays in the mirror for the next start.
import {
  StorageError,
  createNoteText,
  displayTitle,
  parseNote,
  splitNoteSource,
  ulid,
  type StorageBackend,
  type Ulid,
} from "@postapad/core";
import { recoverPending, type PendingStorage } from "../storage/save-scheduler";

/** Title of a recovered copy: the original title, marked. Stored data, so not translated. */
export function copyTitle(sourceText: string): string {
  const title = displayTitle(parseNote(sourceText)).normalize("NFC");
  return `Recovered: ${Array.from(title).slice(0, 80).join("")}`;
}

/**
 * The text of a new note holding `body`. The frontmatter uses the body's own line ending (the first one in it),
 * so a CRLF body does not get an LF frontmatter: the editor takes its line separator from the first line and
 * would otherwise give new lines a different ending than the rest of the body.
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
  const now = new Date().toISOString();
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

export async function recoverNotes(
  backend: StorageBackend,
  storage?: PendingStorage | null,
): Promise<RecoveryResult> {
  const result: RecoveryResult = { restored: 0, copies: 0, failed: 0 };
  const run = recoverPending(async (entry) => {
    let rec;
    try {
      rec = await backend.read(entry.id);
    } catch (err) {
      if (!(err instanceof StorageError && err.code === "not-found")) throw err;
      // The note is gone (never stored, or purged): keep the text as a note again.
      const src = splitNoteSource(entry.text);
      if (parseNote(entry.text).id === entry.id.toUpperCase()) {
        await backend.create(entry.text);
        result.restored++;
      } else {
        await createCopy(backend, src.body, copyTitle(entry.text));
        result.copies++;
      }
      return;
    }
    if (rec.text === entry.text) return; // the write had succeeded; only the mirror was left
    // The stored note is still the version the text was based on (same rev): the pending text is simply newer.
    // Revs, not clocks: a timestamp comparison could let older text overwrite a newer version (clock changes,
    // same-millisecond writes, other devices). An entry without a base rev is never written in place.
    if (rec.trashedAt === null && entry.base !== undefined && rec.rev === entry.base) {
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
