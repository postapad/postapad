// The demo's storage: a MemoryBackend filled with the sample vault before the session starts.
import { MemoryBackend, type StorageBackend } from "@postapad/core";
import { demoParams } from "./flags";
import { sampleVault } from "./vault";

const DAY = 24 * 60 * 60 * 1000;

export async function createDemoBackend(): Promise<StorageBackend> {
  const p = demoParams();
  const vault = sampleVault(p);
  const start = Date.now();
  let at: number | null = start;
  // While seeding, each note carries its own "last changed" time; afterwards the real clock runs.
  const backend = new MemoryBackend({ now: () => at ?? Date.now() });
  if (p.scene !== "empty") {
    for (const n of vault.notes) {
      at = start - n.ageDays * DAY;
      await backend.create(n.text, { group: n.group });
    }
  }
  at = null;
  return backend;
}
