import { describe, expect, it } from "vitest";
import { MemoryBackend } from "@postapad/core";
import { SidecarBackend, SidecarLink, type HelloResult } from "@postapad/sidecar-client";
import { desktopVaultJsonText } from "./git-sync";

const hello = (readOnly: boolean): HelloResult =>
  ({
    sidecarApi: 1,
    version: "0",
    vault: { id: "01JH0000000000000000000001", name: "V", readOnly },
    capabilities: { kind: "folder", fileNames: true },
    limits: {
      maxFrameBytes: 1000,
      maxNoteBytes: 1000,
      maxBlobBytes: 1000,
      maxBatchItems: 10,
      maxReadMany: 10,
      maxInFlightPerConn: 10,
    },
  }) as unknown as HelloResult;

function sidecar(readOnly: boolean): SidecarBackend {
  const link = { subscribe: () => () => undefined } as unknown as SidecarLink;
  return new SidecarBackend(link, 1, hello(readOnly), { onClose: () => Promise.resolve() });
}

describe("the desktop vault.json text", () => {
  it("is the canonical file the sidecar writes, with the vault id", async () => {
    const text = await desktopVaultJsonText(sidecar(false))!();
    expect(text).toBe(
      '{"fileNaming":"title","id":"01JH0000000000000000000001","postapadVault":1,"renameOnTitleChange":true}',
    );
  });

  it("is absent for a read-only vault and for storage that is not a sidecar", () => {
    expect(desktopVaultJsonText(sidecar(true))).toBeUndefined();
    expect(desktopVaultJsonText(new MemoryBackend())).toBeUndefined();
  });
});
