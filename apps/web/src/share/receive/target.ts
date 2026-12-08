// The app's vault as a share import target: only creates notes, attachments of the notes it created, and missing label
// definitions. See import.ts for why there is no write to existing data.
import { ulid, type Ulid } from "@postapad/core";
import { withNewId } from "../../io/importPlan";
import { getLabelDefs, setLabelDefs } from "../../labels/store";
import { getBackend, runBulk } from "../../notes/store";
import type { ShareImportTarget } from "./import";

/** Notes per storage commit while importing. */
const IMPORT_CHUNK = 200;

export function appShareImportTarget(): ShareImportTarget {
  return {
    async existingTexts(ids) {
      const b = getBackend();
      const out = new Map<string, string>();
      const records = await b.readMany(ids);
      records.forEach((r) => {
        if (r) out.set(r.id.toUpperCase(), r.text);
      });
      return out;
    },
    addNotes(items) {
      const b = getBackend();
      return runBulk(async () => {
        const results = await b.createMany(
          items.map((i) => (i.group === "" ? { text: i.text } : { text: i.text, group: i.group })),
          { chunkSize: IMPORT_CHUNK },
        );
        return results.map((r) => {
          if (r.ok) return r.note.id;
          console.warn("share import: a note could not be stored", r.error.code);
          return null;
        });
      });
    },
    async addAttachment(noteId, name, data) {
      const b = getBackend();
      if (!b.capabilities.blobs) throw new Error("attachments are not supported here");
      await b.putBlob(noteId, name, data);
    },
    labelNames: () => getLabelDefs().map((d) => d.name),
    addLabels: (labels) =>
      setLabelDefs([...getLabelDefs(), ...labels.map((l) => ({ name: l.name, color: l.color }))]),
    newId: () => ulid(),
    withNewId: (text, id) => withNewId(text, id as Ulid),
  };
}
