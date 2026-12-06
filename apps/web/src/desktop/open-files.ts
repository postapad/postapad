// Files the OS handed to the app ("Open with", a second launch). A note of the open vault opens; a markdown file
// from elsewhere is only offered as an import (the original is never written); an unreadable one is named.
import { t } from "../i18n";
import { importFiles } from "../io/actions";
import { openNote } from "../notes";
import { showToast } from "../shell/toast";
import type { OpenedFile } from "@postapad/core";
import type { DesktopApi } from "../platform";

const REASON = {
  "too-large": (name: string) =>
    t("desktop.file.tooLarge", "{name} is too large to open.", { name }),
  "not-utf8": (name: string) =>
    t("desktop.file.notUtf8", "{name} is not a UTF-8 text file.", { name }),
  io: (name: string) => t("desktop.file.io", "{name} could not be read.", { name }),
} as const;

export function handleOpenedFile(file: OpenedFile): void {
  if (file.kind === "note") {
    void openNote(file.noteId).then((rec) => {
      if (!rec) showToast(t("link.missing", "No note matches this link."), undefined, 4000);
    });
  } else if (file.kind === "external") {
    showToast(
      t("desktop.file.offer", "{name} is outside your vault.", { name: file.name }),
      {
        label: t("desktop.file.import", "Import as a new note"),
        run: () =>
          void importFiles([{ name: file.name, bytes: new TextEncoder().encode(file.text) }], () =>
            Promise.resolve("keep-both"),
          ).then(
            (sum) => {
              if (sum.imported === 0)
                showToast(
                  t("desktop.file.importFailed", "The file could not be imported."),
                  undefined,
                  4000,
                );
            },
            () =>
              showToast(
                t("desktop.file.importFailed", "The file could not be imported."),
                undefined,
                4000,
              ),
          ),
      },
      15000,
    );
  } else {
    showToast(REASON[file.reason](file.name), undefined, 6000);
  }
}

/** Starts listening once the notes are loaded (the shell queues files until the page subscribes). */
export function listenForOpenedFiles(api: DesktopApi, ready: Promise<unknown>): void {
  void ready.then(
    () => {
      api.files.onOpen((files) => files.forEach(handleOpenedFile));
    },
    () => undefined,
  );
}
