// The attachment viewer window (`?view=attachment`). It reads the attachment from storage itself (it needs only the
// note id and the name from the address), then:
//  - raster images: shown in this page by an <img> over a blob URL of a type chosen here from the file name (never the
//    stored one). The window is never navigated to the blob: the desktop app refuses that (its windows only ever
//    show the app page), which left this window on "Opening…" for good;
//  - PDFs: handed to the browser's own viewer by navigating this window to a blob URL (not on desktop, which offers
//    "Save as…" instead);
//  - everything else, SVG and HTML included (they can run script): shows the file's details and offers "Save as…".
// Nothing the file contains is ever interpreted by the app: no innerHTML, no script, no frame.
import { useEffect, useState } from "preact/hooks";
import { StorageError } from "@postapad/core";
import { t, useLang } from "../i18n";
import { IdbBackend, NewerDatabaseError } from "../storage/idb-backend";
import { openDesktopBackend } from "../desktop/backend";
import { getPlatform } from "../platform";
import { badgeLabel, formatSize, kindOf, looksLikePdf, viewerTypeOf } from "../attachments/kinds";
import { parseViewerSearch, type ViewerTarget } from "./route";
import { saveAs } from "./save";
import { windowTitle } from "../profiles/view";
import "./viewer.css";

type State =
  | { s: "loading" }
  | { s: "opening" }
  | { s: "image"; url: string }
  | { s: "error"; message: string }
  | { s: "save"; bytes: Uint8Array; scripty: boolean; saved: boolean };

async function load(target: ViewerTarget): Promise<Uint8Array> {
  // The desktop app reads through its storage engine (no IndexedDB there); the browser reads its own database.
  const desktop = getPlatform().desktop;
  const backend = desktop ? await openDesktopBackend(desktop) : await IdbBackend.open();
  try {
    return await backend.getBlob(target.noteId, target.name);
  } finally {
    await backend.close();
  }
}

function failure(err: unknown): string {
  if (err instanceof StorageError && err.code === "not-found") {
    return t("viewer.missing", "This attachment no longer exists.");
  }
  if (err instanceof NewerDatabaseError) {
    return t("viewer.newer", "The app was updated. Reload this window.");
  }
  return t("viewer.failed", "The attachment could not be read.");
}

export function Viewer() {
  useLang();
  const target = parseViewerSearch(window.location.search);
  const [state, setState] = useState<State>({ s: "loading" });

  useEffect(() => {
    if (!target) {
      setState({
        s: "error",
        message: t("viewer.badLink", "This is not a valid attachment link."),
      });
      return;
    }
    document.title = windowTitle(target.name);
    let cancelled = false;
    load(target).then(
      (bytes) => {
        if (cancelled) return;
        const type = viewerTypeOf(target.name);
        const kind = kindOf(target.name);
        const pdfOk = kind !== "pdf" || looksLikePdf(bytes.subarray(0, 1024));
        if (type !== null && kind === "image") {
          const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
          setState({ s: "image", url });
          return;
        }
        if (type !== null && pdfOk && !getPlatform().desktop) {
          setState({ s: "opening" });
          const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
          window.location.replace(url);
          return;
        }
        setState({ s: "save", bytes, scripty: kind === "svg" || kind === "html", saved: false });
      },
      (err: unknown) => {
        if (!cancelled) setState({ s: "error", message: failure(err) });
      },
    );
    return () => {
      cancelled = true;
    };
    // The address never changes while the window lives.
  }, []);

  const name = target?.name ?? "";
  return (
    <div class="viewer" data-testid="viewer" data-state={state.s}>
      <header class="viewer-bar">
        <span class="viewer-badge" aria-hidden="true">
          {badgeLabel(name)}
        </span>
        <h1 class="viewer-name" data-testid="viewer-name">
          {name || t("viewer.title", "Attachment")}
        </h1>
      </header>
      <main class="viewer-body">
        {(state.s === "loading" || state.s === "opening") && (
          <p role="status">{t("viewer.loading", "Opening…")}</p>
        )}
        {state.s === "image" && (
          <img
            class="viewer-image"
            data-testid="viewer-image"
            src={state.url}
            alt={name}
            onError={() =>
              setState({
                s: "error",
                message: t("viewer.notImage", "This file is not a picture that can be shown."),
              })
            }
          />
        )}
        {state.s === "error" && (
          <p role="alert" data-testid="viewer-error">
            {state.message}
          </p>
        )}
        {state.s === "save" && (
          <>
            <p data-testid="viewer-size">{formatSize(state.bytes.length)}</p>
            <p>
              {state.scripty
                ? t(
                    "viewer.scripty",
                    "This type of file can run code, so it is not opened here. You can save it.",
                  )
                : t("viewer.noPreview", "This file cannot be shown here. You can save it.")}
            </p>
            <p>
              <button
                type="button"
                class="btn"
                data-testid="viewer-save"
                onClick={() =>
                  void saveAs(name, state.bytes).then((ok) =>
                    setState((s) => (s.s === "save" && ok ? { ...s, saved: true } : s)),
                  )
                }
              >
                {t("viewer.saveAs", "Save as…")}
              </button>
              {state.saved && (
                <span class="viewer-saved" role="status">
                  {t("viewer.saved", "Saved.")}
                </span>
              )}
            </p>
          </>
        )}
      </main>
    </div>
  );
}
