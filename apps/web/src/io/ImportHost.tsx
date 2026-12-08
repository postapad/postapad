// Hidden file input, drop handling on the sidebar, the import conflict dialog and the result line.
// Mounted once inside the sidebar. Imported text is only ever set as text (never HTML).
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n";
import { canWrite } from "../notes/store";
import { importFiles, type ConflictChoice } from "./actions";
import type { ImportFile, RefusedReason } from "./importPlan";
import { InteropHost } from "./InteropDialogs";
import { registerPicker, setIoState, useIoState } from "./state";
import "./io.css";

const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes("Files");

const reasonText = (r: string): string => {
  switch (r as RefusedReason) {
    case "invalid-utf8":
      return t("io.reason.utf8", "not valid UTF-8 text");
    case "invalid-frontmatter":
      return t("io.reason.frontmatter", "its frontmatter is not valid");
    case "invalid-id":
      return t("io.reason.id", "its id is not valid");
    case "store-failed":
      return t("io.reason.store", "it could not be stored");
    case "reserved":
      return t("io.reason.reserved", "it is Postapad's own data or in a hidden folder, not a note");
    default:
      return t("io.reason.type", "not a .md or .txt file");
  }
};

async function runImport(files: File[]): Promise<void> {
  if (files.length === 0) return;
  if (!canWrite()) {
    // Read-only tab (another tab owns the notes) or still starting.
    setIoState({
      summary: null,
      error: t("io.error.readOnly", "Notes cannot be changed in this tab right now."),
    });
    return;
  }
  setIoState({ summary: null, error: null, progress: { done: 0, total: files.length } });
  // Closing the page mid-import would leave the remaining files unstored; ask the browser to confirm.
  const guard = (e: BeforeUnloadEvent) => e.preventDefault();
  window.addEventListener("beforeunload", guard);
  try {
    const read: ImportFile[] = await Promise.all(
      files.map(async (f) => ({
        name: f.name,
        bytes: new Uint8Array(await f.arrayBuffer()),
        lastModified: f.lastModified,
      })),
    );
    const summary = await importFiles(
      read,
      (names) =>
        new Promise<ConflictChoice>((resolve) => {
          setIoState({
            conflict: {
              names,
              resolve: (c) => {
                setIoState({ conflict: null });
                resolve(c);
              },
            },
          });
        }),
      (done, total) => setIoState({ progress: { done, total } }),
    );
    setIoState({ summary });
  } catch (err) {
    console.warn("import failed", err);
    setIoState({ error: t("io.error.import", "Import failed.") });
  } finally {
    window.removeEventListener("beforeunload", guard);
    setIoState({ progress: null });
  }
}

export function ImportHost() {
  const io = useIoState();
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    registerPicker(() => input?.click());
    const aside = input?.closest("aside") as HTMLElement | null;
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); // allow the drop; also stops the browser from opening the file
      if (aside?.contains(e.target as Node)) {
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        aside.dataset.dropActive = "true";
      }
    };
    const leave = (e: DragEvent) => {
      if (aside && !aside.contains(e.relatedTarget as Node | null)) delete aside.dataset.dropActive;
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (aside) delete aside.dataset.dropActive;
      if (aside?.contains(e.target as Node)) void runImport([...(e.dataTransfer?.files ?? [])]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      registerPicker(null);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, []);

  const open = io.conflict !== null;
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  const s = io.summary;
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".md,.markdown,.txt,text/markdown,text/plain"
        data-testid="import-input"
        class="visually-hidden-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const el = e.currentTarget;
          const files = [...(el.files ?? [])];
          el.value = ""; // picking the same file again must fire change again
          void runImport(files);
        }}
      />
      <InteropHost />
      {io.progress !== null && (
        <div class="io-status" role="status" data-testid="io-progress">
          <p>
            {io.progress.notes
              ? t("io.interop.progress", "Storing {done} of {total} notes...", {
                  done: io.progress.done,
                  total: io.progress.total,
                })
              : t("io.progress", "Importing {done} of {total} files...", {
                  done: io.progress.done,
                  total: io.progress.total,
                })}
          </p>
        </div>
      )}
      {(s !== null || io.error !== null) && (
        <div class="io-status" role="status" data-testid="io-status">
          {io.error !== null ? (
            <p>{io.error}</p>
          ) : (
            s && (
              <>
                <p>
                  {t("io.result", "Imported {n} of {total} files.", {
                    n: s.imported,
                    total: s.imported + s.skipped + s.refused.length,
                  })}
                </p>
                {s.keptBoth > 0 && (
                  <p>{t("io.result.keptBoth", "Kept both (new id): {n}", { n: s.keptBoth })}</p>
                )}
                {s.skipped > 0 && (
                  <p>
                    {t("io.result.skipped", "Skipped (id already exists): {n}", { n: s.skipped })}
                  </p>
                )}
                {s.refused.map((r, i) => (
                  <p key={i}>
                    {t("io.result.refused", "Not imported: {name} ({reason})", {
                      name: r.name,
                      reason: reasonText(r.reason),
                    })}
                  </p>
                ))}
              </>
            )
          )}
          <button type="button" onClick={() => setIoState({ summary: null, error: null })}>
            {t("dialog.close", "Close")}
          </button>
        </div>
      )}
      <dialog
        ref={dialogRef}
        class="dialog"
        data-testid="import-conflict-dialog"
        data-backdrop="keep"
        aria-labelledby="import-conflict-title"
        onCancel={(e) => {
          e.preventDefault();
          io.conflict?.resolve("skip");
        }}
      >
        {io.conflict && (
          <div class="dialog-body">
            <h2 id="import-conflict-title">{t("io.conflict.title", "Notes already exist")}</h2>
            <p>
              {t(
                "io.conflict.text",
                "These files have an id that is already used by a note here. Nothing is overwritten.",
              )}
            </p>
            <ul>
              {io.conflict.names.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
            <div class="dialog-actions">
              <button type="button" onClick={() => io.conflict?.resolve("skip")}>
                {t("io.conflict.skip", "Skip them")}
              </button>
              <button
                type="button"
                autofocus
                data-testid="import-keep-both"
                onClick={() => io.conflict?.resolve("keep-both")}
              >
                {t("io.conflict.keepBoth", "Keep both (new id)")}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </>
  );
}
