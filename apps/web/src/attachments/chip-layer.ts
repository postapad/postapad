// Draws the file chip for block embeds whose attachment is not text. The embed box (editor/embed/) marks such a box
// `data-state="binary"`; this layer watches the editor host for those boxes and puts the chip in their body, then
// marks the box `data-state="file"`. A box that shows text for a file the name says is not text (a PDF or image whose
// bytes happen to be valid UTF-8) is turned into a chip the same way. The embed code is not touched: a box is a box
// until this layer upgrades it.
import { matchAttachment } from "@postapad/core";
import { getBindingStatus } from "../editor/binding";
import { currentBackend } from "../editor/embed/embed-host";
import { createChip } from "./chip";
import { isChipKind } from "./kinds";

const wantsChip = (box: HTMLElement): boolean =>
  box.dataset.state === "binary" ||
  (box.dataset.state === "ready" && isChipKind(box.dataset.name ?? ""));

async function upgrade(box: HTMLElement): Promise<void> {
  const name = box.dataset.name;
  const noteId = getBindingStatus().id;
  const backend = currentBackend();
  const body = box.querySelector<HTMLElement>(".cm-embed-body");
  if (!name || noteId === null || !backend || !body) return;
  try {
    const infos = await backend.listBlobs(noteId);
    const stored = matchAttachment(
      name,
      infos.map((i) => i.name),
    );
    const info = infos.find((i) => i.name === stored);
    // The box may have been redrawn, or the file turned into text, while the list was read.
    if (!info || !box.isConnected || !wantsChip(box)) return;
    const chip = createChip(
      box.ownerDocument,
      { noteId, name: info.name, size: info.size },
      { backend: currentBackend },
    );
    body.replaceChildren(chip.el);
    box.dataset.state = "file";
  } catch (err) {
    console.warn("attachment: could not draw the file chip", err);
  }
}

/** Starts watching `host` (the editor's host element). Returns the stop function. */
export function installChipLayer(host: HTMLElement): () => void {
  const busy = new WeakSet<HTMLElement>();
  let queued = false;
  const scan = (): void => {
    queued = false;
    for (const box of host.querySelectorAll<HTMLElement>(".cm-embed")) {
      if (busy.has(box) || !wantsChip(box)) continue;
      busy.add(box);
      void upgrade(box).finally(() => busy.delete(box));
    }
  };
  const mo = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(scan);
  });
  mo.observe(host, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-state"],
  });
  scan();
  return () => mo.disconnect();
}
