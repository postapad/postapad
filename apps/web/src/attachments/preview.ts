// The inline picture of an image attachment, drawn under its file chip in the note (Formatted and Document modes).
// It only displays: the bytes are read from storage, shown through a blob URL of a type picked from the file name
// (never the stored one) in an <img>, which never runs anything, and are never written back. The note text and the
// stored file are not touched. DOM APIs only.
import { openFile, type ChipFile, type ChipHost } from "./chip";
import { kindOf, viewerTypeOf } from "./kinds";

/** Whether `name` is a raster image the preview can show. */
export const canPreview = (name: string): boolean =>
  kindOf(name) === "image" && viewerTypeOf(name) !== null;

/** Builds the preview of `file`; returns its element (empty until the picture is ready) and a cleanup. */
export function createImagePreview(
  doc: Document,
  file: ChipFile,
  host: ChipHost,
): { el: HTMLElement; destroy: () => void } {
  const el = doc.createElement("div");
  el.className = "att-preview";
  el.dataset.testid = "attachment-preview";
  el.hidden = true;
  let url: string | null = null;
  let gone = false;
  const done = (): void => {
    gone = true;
    if (url !== null) URL.revokeObjectURL(url);
    url = null;
  };
  const backend = host.backend();
  const type = viewerTypeOf(file.name);
  if (!backend || type === null) return { el, destroy: done };
  void backend.getBlob(file.noteId, file.name).then(
    (bytes) => {
      if (gone) return;
      url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
      const img = doc.createElement("img");
      img.className = "att-preview-img";
      img.alt = file.name;
      img.decoding = "async";
      img.addEventListener("load", () => {
        el.hidden = false;
      });
      img.addEventListener("error", () => el.remove()); // not a picture after all: the chip stays
      img.addEventListener("dblclick", (e) => {
        e.preventDefault();
        openFile(file);
      });
      img.src = url;
      el.append(img);
    },
    () => el.remove(),
  );
  return { el, destroy: done };
}
