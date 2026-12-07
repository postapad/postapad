// Opt-in measurement (never a gate): POSTAPAD_PERF=1 node scripts/vitest.mjs run state-store.perf
// Saves and reloads a 10k-note base index through the real state service and the real durable writer, and reports
// the longest stretch the main-process event loop was blocked while doing so.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { readJsonFile, writeJsonDurable } from "./atomic-write";
import { createGitSyncStateService } from "./state-store";

const N = Number(process.env.POSTAPAD_PERF_NOTES ?? 10_000);

/** Longest gap between event loop turns while `job` runs (a stall is a gap with no turn in between). */
async function maxStall(job: () => Promise<void>): Promise<{ ms: number; stall: number }> {
  let running = true;
  let worst = 0;
  const watcher = (async () => {
    let last = performance.now();
    while (running) {
      await tick();
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }
  })();
  const t0 = performance.now();
  await job();
  const ms = performance.now() - t0;
  running = false;
  await watcher;
  return { ms, stall: worst };
}

describe.skipIf(!process.env.POSTAPAD_PERF)("git sync state store at scale", () => {
  it(`${N} notes`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "postapad-perf-"));
    try {
      const file = (id: string, part: "state" | "base"): string =>
        join(dir, part === "base" ? `${id}.base.json` : `${id}.json`);
      const svc = createGitSyncStateService({
        files: {
          read: (id, part) => readJsonFile(file(id, part)),
          write: (id, part, v) => writeJsonDurable(file(id, part), v),
          remove: () => Promise.resolve(),
        },
        currentVaultId: () => Promise.resolve("v1"),
      });
      const sha = (i: number): string => i.toString(16).padStart(40, "0");
      const commit = "c".repeat(40);
      const entries = Array.from({ length: N }, (_, i) => ({
        path: `notes/2026/some-note-title-${i}.md`,
        sha: sha(i),
        mode: "100644",
        size: 1234,
        noteId: `01HZZZZZZZZZZZZZZZZZZ${String(i).padStart(5, "0")}`,
        title: `Some note title ${i}`,
      }));
      const blobs = entries.map((e, i) => ({ key: `note:${e.noteId}:${i}`, sha: e.sha }));
      await svc.call("putBlobIds", blobs);
      const save = await maxStall(() => svc.call("saveBaseIndex", { commit, entries }) as never);
      const blobSave = await maxStall(() => svc.call("putBlobIds", blobs) as never);
      // A fresh service reads the files back.
      const fresh = createGitSyncStateService({
        files: {
          read: (id, part) => readJsonFile(file(id, part)),
          write: (id, part, v) => writeJsonDurable(file(id, part), v),
          remove: () => Promise.resolve(),
        },
        currentVaultId: () => Promise.resolve("v1"),
      });
      let loaded: unknown;
      const load = await maxStall(async () => {
        loaded = await fresh.call("loadBaseIndex", commit);
      });
      expect((loaded as { entries: unknown[] }).entries).toHaveLength(N);
      process.stderr.write(
        `[perf] ${N} notes: saveBaseIndex ${save.ms.toFixed(0)} ms (longest stall ${save.stall.toFixed(1)} ms); ` +
          `putBlobIds ${blobSave.ms.toFixed(0)} ms (stall ${blobSave.stall.toFixed(1)} ms); ` +
          `first load ${load.ms.toFixed(0)} ms (stall ${load.stall.toFixed(1)} ms)
`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
