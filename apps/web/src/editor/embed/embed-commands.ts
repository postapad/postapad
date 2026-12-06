// "Insert text file…" (Format menu, command palette): stores a picked text file as an attachment of the open note
// and writes its embed `![[name]]` on a line of its own (docs/FORMAT.md §6.5). The file must be UTF-8 text; other
// files are refused with a message and nothing is stored.
import { maybe } from "../../optional-env";
import {
  attachmentNameFor,
  formatEmbed,
  uniqueAttachmentName,
  type StorageBackend,
} from "@postapad/core";
import { t } from "../../i18n";
import { registerCommand, registerMenuItems } from "../../commands/registry";
import { setIoState } from "../../io/state";
import { canWrite } from "../../notes/store";
import { getBindingStatus } from "../binding";
import { FORMAT_MENU, getActiveEditor } from "../commands";
import { currentBackend } from "./embed-host";
import { decodeAttachmentText, insertEmbedEdit } from "./embed-model";
import { TEXT_MAX_BYTES } from "./embed-policy";

/** Media types and extensions offered by the picker (any file can still be picked; only UTF-8 text is accepted). */
const ACCEPT =
  "text/*,.txt,.md,.markdown,.csv,.tsv,.json,.log,.yaml,.yml,.xml,.ini,.toml,.cfg,.conf,.srt,.vtt,.tex";

/** Whether a text file can be inserted into the open note now (a code note has no embeds). */
export function canInsertTextFile(): boolean {
  const s = getBindingStatus();
  const b = currentBackend();
  const ed = getActiveEditor();
  return (
    ed !== null &&
    !ed.isCodeMode() &&
    s.id !== null &&
    s.readOnly === null &&
    canWrite() &&
    b?.capabilities.blobs === true
  );
}

/**
 * Stores `file` as an attachment of the open note (a unique name derived from its file name) and inserts its embed at
 * the caret. Returns the attachment name, or null when nothing was inserted (a message is shown).
 */
export async function insertTextFile(file: File): Promise<string | null> {
  const ed = getActiveEditor();
  const id = getBindingStatus().id;
  const b: StorageBackend | null = currentBackend();
  if (!ed || id === null || !b || !canInsertTextFile()) {
    setIoState({ error: t("io.error.readOnly", "Notes cannot be changed in this tab right now.") });
    return null;
  }
  // The open note may change while the file is read or stored: never attach to one note and embed in another.
  const stillOpen = () =>
    getActiveEditor() === ed && getBindingStatus().id === id && canInsertTextFile();
  if (file.size > TEXT_MAX_BYTES) {
    // Too big to edit in the note: refused before it is read. "Attach file…" keeps any size as a chip.
    setIoState({
      error: t(
        "editor.embed.tooLarge",
        "{name} is larger than {limit} MB, too big to edit in a note. Nothing was inserted. Use Attach file to add it as a file.",
        { name: file.name, limit: String(TEXT_MAX_BYTES / (1024 * 1024)) },
      ),
    });
    return null;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!stillOpen()) {
    setIoState({ error: t("editor.embed.insertFailed", "The file could not be attached.") });
    return null;
  }
  if (decodeAttachmentText(bytes) === null) {
    setIoState({
      error: t("editor.embed.notText", "{name} is not a UTF-8 text file. Nothing was inserted.", {
        name: file.name,
      }),
    });
    return null;
  }
  try {
    const existing = (await b.listBlobs(id, { includeTrashed: true })).map((i) => i.name);
    const name = uniqueAttachmentName(attachmentNameFor(file.name), existing);
    if (!stillOpen()) throw new Error("the open note changed");
    await b.putBlob(id, name, bytes, { type: file.type || "text/plain" });
    if (ed.isComposing()) await ed.commitComposition();
    // Stored but no longer the open note: the attachment is kept (never deleted implicitly), nothing is embedded.
    if (!stillOpen()) throw new Error("the open note changed");
    ed.applyEdit(insertEmbedEdit(ed.getLineView(), ed.getSelection(), formatEmbed(name)));
    return name;
  } catch (err) {
    console.warn("embed: could not insert the file", err);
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
  el.accept = ACCEPT;
  el.className = "visually-hidden-input";
  el.tabIndex = -1;
  el.setAttribute("aria-hidden", "true");
  el.dataset.testid = "embed-input";
  el.addEventListener("change", () => {
    const file = el.files?.[0];
    el.value = ""; // picking the same file again must fire change again
    if (file) void insertTextFile(file);
  });
  document.body.appendChild(el);
  input = el;
  return el;
}

export function registerEmbedCommands(): void {
  registerCommand({
    id: "insert.textFile",
    title: () => t("cmd.insert.textFile", "Insert text file…"),
    enabled: canInsertTextFile,
    run: () => fileInput()?.click(),
  });
  registerMenuItems(FORMAT_MENU, ["-", "insert.textFile"]);
  fileInput();
}
