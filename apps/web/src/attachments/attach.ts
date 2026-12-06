// "Attach file…": stores any picked or dropped file as an attachment of the open note (a unique name derived from its
// file name, docs/FORMAT.md §6.5) and writes its embed `![[name]]` on a line of its own after the caret line. The
// attachment keeps the exact bytes. Whether it is drawn as an editable text box or as a file chip is decided when it
// is shown (UTF-8 text: box; anything else: chip).
import { maybe } from "../optional-env";
import {
  attachmentNameFor,
  formatEmbed,
  matchAttachment,
  uniqueAttachmentName,
  type StorageBackend,
} from "@postapad/core";
import { t } from "../i18n";
import { setIoState } from "../io/state";
import { getBindingStatus } from "../editor/binding";
import { getActiveEditor } from "../editor/commands";
import { currentBackend } from "../editor/embed/embed-host";
import { canInsertTextFile } from "../editor/embed/embed-commands";
import { insertEmbedEdit } from "../editor/embed/embed-model";
import { showToast } from "../shell/toast";
import { formatSize } from "./kinds";
import {
  ATTACHMENT_MIME,
  decodeAttachmentRef,
  hasAttachmentDrag,
  type AttachmentRef,
} from "./drag";

/** Whether a file can be attached to the open note now (a writable note, storage with attachments). */
export const canAttachFile = canInsertTextFile;

/** Files at least this big get a "Attaching…" notice (reading and storing them takes a moment). */
const NOTICE_BYTES = 2 * 1024 * 1024;

/** Stores one file and inserts its embed. Returns the attachment name, or null when nothing was inserted. */
export async function attachFile(file: File): Promise<string | null> {
  const ed = getActiveEditor();
  const id = getBindingStatus().id;
  const b: StorageBackend | null = currentBackend();
  if (!ed || id === null || !b || !canAttachFile()) {
    setIoState({ error: t("io.error.readOnly", "Notes cannot be changed in this tab right now.") });
    return null;
  }
  // The open note may change while the file is read or stored: never attach to one note and embed in another.
  const stillOpen = (): boolean =>
    getActiveEditor() === ed && getBindingStatus().id === id && canAttachFile();
  try {
    if (file.size >= NOTICE_BYTES) {
      showToast(
        t("attach.working", "Attaching {name} ({size})…", {
          name: file.name,
          size: formatSize(file.size),
        }),
        undefined,
        60_000,
      );
    }
    // One read; the backend copies once more. No decoding or other pass over the bytes here.
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!stillOpen()) throw new Error("the open note changed");
    const name = await uniqueNameFor(b, id, file.name);
    if (!stillOpen()) throw new Error("the open note changed");
    await b.putBlob(id, name, bytes, { type: file.type || "application/octet-stream" });
    if (ed.isComposing()) await ed.commitComposition();
    // Stored but no longer the open note: the attachment is kept (never deleted implicitly), nothing is embedded.
    if (!stillOpen()) throw new Error("the open note changed");
    ed.applyEdit(insertEmbedEdit(ed.getLineView(), ed.getSelection(), formatEmbed(name)));
    if (file.size >= NOTICE_BYTES) {
      showToast(t("attach.done", "Attached {name}.", { name }));
    }
    return name;
  } catch (err) {
    console.warn("attach: could not attach the file", err);
    setIoState({ error: t("editor.embed.insertFailed", "The file could not be attached.") });
    return null;
  }
}

/**
 * A name for a new attachment of note `id` that no stored file has, trashed ones included (a trashed file keeps its
 * bytes, so reusing its name would overwrite them).
 */
export async function uniqueNameFor(
  b: StorageBackend,
  id: string,
  fileName: string,
): Promise<string> {
  const existing = (await b.listBlobs(id, { includeTrashed: true })).map((i) => i.name);
  return uniqueAttachmentName(attachmentNameFor(fileName), existing);
}

/** Attaches files one after another (each embed goes after the previous one). */
export async function attachFiles(files: readonly File[]): Promise<void> {
  for (const f of files) {
    if ((await attachFile(f)) === null) break;
  }
}

/**
 * Inserts the embed of an attachment that is already stored, on a line of its own after the line at `at` (the caret
 * when null). A file of the open note is only embedded; a file of another note is copied into the open note first
 * (an embed shows the note's own attachments, FORMAT.md §6.5), under a unique name. Returns the name embedded, or
 * null when nothing was inserted.
 */
export async function insertStoredAttachment(
  ref: AttachmentRef,
  at: number | null = null,
): Promise<string | null> {
  const ed = getActiveEditor();
  const id = getBindingStatus().id;
  const b: StorageBackend | null = currentBackend();
  if (!ed || id === null || !b || !canAttachFile()) {
    setIoState({ error: t("io.error.readOnly", "Notes cannot be changed in this tab right now.") });
    return null;
  }
  const stillOpen = (): boolean =>
    getActiveEditor() === ed && getBindingStatus().id === id && canAttachFile();
  try {
    let name = ref.name;
    if (ref.noteId.toUpperCase() !== id.toUpperCase()) {
      const info = (await b.listBlobs(ref.noteId)).find((i) => i.name === ref.name);
      if (!info) throw new Error("the attachment is gone");
      const bytes = await b.getBlob(ref.noteId, ref.name);
      if (!stillOpen()) throw new Error("the open note changed");
      name = await uniqueNameFor(b, id, ref.name);
      await b.putBlob(id, name, bytes, { type: info.type || "application/octet-stream" });
    } else {
      const stored = (await b.listBlobs(id)).map((i) => i.name);
      const hit = matchAttachment(ref.name, stored);
      if (hit === null) throw new Error("the attachment is gone");
      name = hit;
    }
    if (ed.isComposing()) await ed.commitComposition();
    if (!stillOpen()) throw new Error("the open note changed");
    const pos = at === null ? ed.getSelection().to : Math.min(at, ed.getLineView().length);
    ed.applyEdit(insertEmbedEdit(ed.getLineView(), { from: pos, to: pos }, formatEmbed(name)));
    return name;
  } catch (err) {
    console.warn("attach: could not insert the attachment", err);
    setIoState({ error: t("editor.embed.insertFailed", "The file could not be attached.") });
    return null;
  }
}

let input: HTMLInputElement | null = null;

/** The hidden file input (kept in the document: iOS ignores a second pick from a detached input). */
function fileInput(): HTMLInputElement | null {
  if (input?.isConnected) return input;
  if (typeof document === "undefined" || !maybe(document).body) return null;
  const el = document.createElement("input");
  el.type = "file";
  el.multiple = true;
  el.className = "visually-hidden-input";
  el.tabIndex = -1;
  el.setAttribute("aria-hidden", "true");
  el.dataset.testid = "attach-input";
  el.addEventListener("change", () => {
    const files = [...(el.files ?? [])];
    el.value = ""; // picking the same file again must fire change again
    if (files.length > 0) void attachFiles(files);
  });
  document.body.appendChild(el);
  input = el;
  return el;
}

/** Opens the file picker. */
export function pickFilesToAttach(): void {
  fileInput()?.click();
}

/** Makes the editor host take dropped files as attachments (instead of the editor reading them as text). */
export function installEditorDrop(host: HTMLElement): () => void {
  const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes("Files");
  const accepts = (e: DragEvent): boolean => hasFiles(e) || hasAttachmentDrag(e);
  const over = (e: DragEvent) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = canAttachFile() ? (hasFiles(e) ? "copy" : "link") : "none";
    }
    host.dataset.dropActive = "true";
  };
  const leave = (e: DragEvent) => {
    if (!host.contains(e.relatedTarget as Node | null)) delete host.dataset.dropActive;
  };
  const drop = (e: DragEvent) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation(); // the editor and the sidebar import must not see it
    delete host.dataset.dropActive;
    if (!hasFiles(e)) {
      // A row dragged out of the Attachments view: its embed goes in at the drop point.
      const ref = decodeAttachmentRef(e.dataTransfer?.getData(ATTACHMENT_MIME));
      if (ref)
        void insertStoredAttachment(
          ref,
          getActiveEditor()?.posAtCoords(e.clientX, e.clientY) ?? null,
        );
      return;
    }
    void attachFiles([...(e.dataTransfer?.files ?? [])]);
  };
  host.addEventListener("dragover", over, true);
  host.addEventListener("dragleave", leave, true);
  host.addEventListener("drop", drop, true);
  return () => {
    host.removeEventListener("dragover", over, true);
    host.removeEventListener("dragleave", leave, true);
    host.removeEventListener("drop", drop, true);
  };
}
