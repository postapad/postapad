// The app side of embeds: which note is open and where its attachments are stored.
import type { StorageBackend } from "@postapad/core";
import { getBindingStatus } from "../binding";
import { getBackend } from "../../notes/store";
import type { EmbedHost } from "./embed-widget";

/** The open note's storage, or null before the notes store started. */
export function currentBackend(): StorageBackend | null {
  try {
    return getBackend();
  } catch {
    return null;
  }
}

export const appEmbedHost: EmbedHost = {
  noteId: () => getBindingStatus().id,
  backend: currentBackend,
};
