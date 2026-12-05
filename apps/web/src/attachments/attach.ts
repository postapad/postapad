// "Attach file…": stores any picked or dropped file as an attachment of the open note (a unique name derived from its
// file name, docs/FORMAT.md §6.5) and writes its embed `![[name]]` on a line of its own after the caret line. The
// attachment keeps the exact bytes. Whether it is drawn as an editable text box or as a file chip is decided when it
// is shown (UTF-8 text: box; anything else: chip).
import { maybe } from "../optional-env";
import {
  attachmentNameFor,
  formatEmbed,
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
    const existing = (await b.listBlobs(id)).map((i) => i.name);
    const name = uniqueAttachmentName(attachmentNameFor(file.name), existing);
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

/** Attaches files one after another (each embed goes after the previous one). */
export async function attachFiles(files: readonly File[]): Promise<void> {
  for (const f of files) {
    if ((await attachFile(f)) === null) break;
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
  const over = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = canAttachFile() ? "copy" : "none";
    host.dataset.dropActive = "true";
  };
  const leave = (e: DragEvent) => {
    if (!host.contains(e.relatedTarget as Node | null)) delete host.dataset.dropActive;
  };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation(); // the editor and the sidebar import must not see it
    delete host.dataset.dropActive;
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
