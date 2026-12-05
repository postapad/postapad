// The single place that decides which StorageBackend the app uses.
import { MemoryBackend, type StorageBackend } from "@postapad/core";

/** Swap this one line for the persistent backend when it lands. */
export function createBackend(): StorageBackend {
  return new MemoryBackend();
}
