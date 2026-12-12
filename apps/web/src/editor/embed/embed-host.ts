// The app side of embeds: which note is open and where its attachments are stored.
import type { StorageBackend } from "@postapad/core";
import { getBindingStatus } from "../binding";
import { getBackend } from "../../notes/store";
import { canPreview, createImagePreview } from "../../attachments/preview";
import { getSettings, subscribeSettings } from "../../settings/store";
import type { ChipProvider, EmbedHost } from "./embed-widget";

/** The open note's storage, or null before the notes store started. */
export function currentBackend(): StorageBackend | null {
  try {
    return getBackend();
  } catch {
    return null;
  }
}

let chipProvider: ChipProvider | null = null;

/** Sets who draws file chips for attachments the box does not show as text (the attachments module). */
export function registerChipProvider(p: ChipProvider | null): void {
  chipProvider = p;
}

export const appEmbedHost: EmbedHost = {
  noteId: () => getBindingStatus().id,
  backend: currentBackend,
  chipFor: (name, size, type, binary) => chipProvider?.(name, size, type, binary) ?? null,
  previewFor: (name) =>
    getSettings().imagePreview && canPreview(name) ? createImagePreview : null,
  onPreviewChange: (fn) => {
    let on = getSettings().imagePreview;
    return subscribeSettings((s) => {
      if (s.imagePreview === on) return;
      on = s.imagePreview;
      fn();
    });
  },
};
