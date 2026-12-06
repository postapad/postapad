import { LABELS_FILE_NAME, MemoryBackend } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { copyLabelsFile } from "./copy-labels";

const TEXT = '{"version":1,"labels":[]}\n';

describe("copyLabelsFile", () => {
  it("copies labels.json to the other vault", async () => {
    const a = new MemoryBackend();
    const b = new MemoryBackend();
    await a.writeVaultFile(LABELS_FILE_NAME, TEXT, { expectedRev: null });
    expect(await copyLabelsFile(a, b)).toBe(true);
    expect((await b.readVaultFile(LABELS_FILE_NAME)).text).toBe(TEXT);
  });
  it("skips when the source has no labels.json", async () => {
    const a = new MemoryBackend();
    const b = new MemoryBackend();
    expect(await copyLabelsFile(a, b)).toBe(false);
    await expect(b.readVaultFile(LABELS_FILE_NAME)).rejects.toThrow();
  });
  it("skips when a side keeps no vault files", async () => {
    const a = new MemoryBackend();
    await a.writeVaultFile(LABELS_FILE_NAME, TEXT, { expectedRev: null });
    expect(await copyLabelsFile(a, new MemoryBackend({ vaultFiles: false }))).toBe(false);
  });
});
