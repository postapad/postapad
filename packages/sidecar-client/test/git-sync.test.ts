// The git sync engine over a real sidecar (docs/GIT-SYNC.md sections 3.3 and 5): derived trash and attachment
// files equal the files the sidecar writes, a desktop first push carries the vault's own vault.json, and an edit made
// outside the app between the plan and the apply is never overwritten.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBackend, createNoteText, type StorageBackend } from "@postapad/core";
import { blobMetaPath, trashMetaPath, vaultJson } from "../../git-sync/src/index";
import { FakeGitHub } from "../../git-sync/test/support/fake-github";
import { makeDevice, ulidOf } from "../../git-sync/test/support/device";
import { locateBinary, openConnection, startSidecar, stopSidecar } from "./harness";

const { path: bin, tried } = locateBinary();
const CREATED = "2026-12-01T09:00:00+09:00";
const note = (id: string, body: string): string =>
  createNoteText({ id: id as never, created: CREATED, updated: CREATED }, body);

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0))
    await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function tempVault(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "postapad-gs-"));
  dirs.push(d);
  return d;
}

/** Runs `hook` once before the first call of `method`, then forwards every call. */
function before(inner: StorageBackend, method: string, hook: () => Promise<void>): StorageBackend {
  let done = false;
  return new Proxy(inner, {
    get(target, prop) {
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        if (prop === method && !done) {
          done = true;
          await hook();
        }
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

const suite = bin === null ? describe.skip : describe;
suite(
  `git sync over a real sidecar${bin === null ? ` (skipped: no binary at ${tried})` : ""}`,
  () => {
    const binary = bin ?? "";

    it("pushes trash.json, blobs/<ID>.json and vault.json as the sidecar's own files", async () => {
      const dir = await tempVault();
      const proc = await startSidecar(binary, dir, true);
      try {
        const backend = await openConnection(proc);
        const id = ulidOf(1);
        await backend.create(note(id, "one\n"), { group: "work" });
        const live = ulidOf(2);
        await backend.create(note(live, "two\n"));
        await backend.putBlob(live, "a.png", new Uint8Array([1, 2, 3]), { type: "image/png" });
        await backend.putBlob(live, "b.txt", new Uint8Array([4, 5]), { type: "text/plain" });
        await backend.trashBlob(live, "b.txt");
        await backend.trash(id);

        const fake = new FakeGitHub();
        const vaultText = await readFile(join(dir, ".postapad", "vault.json"), "utf8");
        const dev = makeDevice({
          fake,
          storage: backend,
          vaultId: proc.hello.vault.id,
          vaultJsonText: () =>
            Promise.resolve(
              vaultJson({
                id: proc.hello.vault.id,
                fileNaming: "title",
                renameOnTitleChange: true,
              }),
            ),
        });
        const report = await dev.engine.sync();
        expect(report.outcome).not.toBe("failed");
        const files = fake.files();

        const onDisk = async (rel: string): Promise<string> =>
          readFile(join(dir, ...rel.split("/")), "utf8");
        expect(files[trashMetaPath(id)]).toBe(
          await onDisk(`.postapad/trash/notes/${id}/trash.json`),
        );
        expect(files[blobMetaPath(live)]).toBe(await onDisk(`.postapad/blobs/${live}.json`));
        expect(files[".postapad/vault.json"]).toBe(vaultText);
      } finally {
        await stopSidecar(proc);
      }
    });

    for (const kind of ["directory", "symlink"] as const) {
      it(`a skill file replaced by a ${kind} on disk is left alone, never deleted from the repository`, async () => {
        const dir = await tempVault();
        const proc = await startSidecar(binary, dir, true);
        try {
          const backend = await openConnection(proc);
          const fake = new FakeGitHub();
          await backend.writeVaultFile("skills/x.md", "keep me\n", { expectedRev: null });
          const dev = makeDevice({
            fake,
            storage: backend,
            vaultId: proc.hello.vault.id,
            idStart: 700,
          });
          expect((await dev.engine.sync()).outcome).toBe("synced");
          expect(fake.files()[".postapad/skills/x.md"]).toBe("keep me\n");

          const abs = join(dir, ".postapad", "skills", "x.md");
          await rm(abs);
          if (kind === "directory") await mkdir(abs);
          else {
            await writeFile(join(dir, "target.txt"), "outside\n", "utf8");
            try {
              await symlink(join(dir, "target.txt"), abs);
            } catch {
              return; // symlinks are not permitted here
            }
          }
          for (let i = 0; i < 2; i++) {
            const r = await dev.engine.sync();
            expect(r.error).toBeUndefined();
            expect(r.items.map((x) => x.kind)).toContain("untouched-remote");
            expect(fake.files()[".postapad/skills/x.md"]).toBe("keep me\n");
          }
        } finally {
          await stopSidecar(proc);
        }
      });
    }

    it("never overwrites an edit made on disk between the plan and the apply", async () => {
      const dir = await tempVault();
      const proc = await startSidecar(binary, dir, true);
      try {
        const real = await openConnection(proc);
        const fake = new FakeGitHub();
        const id = ulidOf(7);
        const body = (a: string, c: string): string => `${a}\nb\n${c}\n`;
        // Another device pushes the note, this device pulls it, then the other device changes line 1.
        const other = makeDevice({
          fake,
          storage: new MemoryBackend(),
          vaultId: "OTHER",
          idStart: 500,
        });
        await other.storage.create(note(id, body("a", "c")));
        expect((await other.engine.sync()).outcome).not.toBe("failed");

        let editedOnDisk = "";
        const storage = before(real, "write", async () => {
          const path = (await real.list()).find((s) => s.id === id)!.path!;
          const abs = join(dir, ...path.split("/"));
          editedOnDisk = (await readFile(abs, "utf8")).replace("\nc\n", "\nC-external\n");
          await writeFile(abs, editedOnDisk, "utf8");
        });
        const mine = makeDevice({ fake, storage, vaultId: proc.hello.vault.id, idStart: 900 });
        expect((await mine.engine.sync()).outcome).not.toBe("failed");
        const abs = join(dir, ...(await real.list()).find((s) => s.id === id)!.path!.split("/"));

        const rec = await other.storage.read(id);
        await other.storage.write(id, rec.text.replace("\na\n", "\nA-remote\n"), {
          expectedRev: rec.rev,
        });
        expect((await other.engine.sync()).outcome).not.toBe("failed");

        const report = await mine.engine.sync();
        expect(report.items.map((i) => i.kind)).toContain("apply-retry");
        // The external edit is still the file's content: nothing replaced it.
        expect(await readFile(abs, "utf8")).toBe(editedOnDisk);

        // The next sync plans again and both edits end up in the file.
        expect((await mine.engine.sync()).outcome).not.toBe("failed");
        // The title is the first line, so the file may have been renamed: ask the sidecar where it is now.
        const now = (await real.list()).find((s) => s.id === id)!.path!;
        const final = await readFile(join(dir, ...now.split("/")), "utf8");
        expect(final).toContain("A-remote");
        expect(final).toContain("C-external");
      } finally {
        await stopSidecar(proc);
      }
    });
  },
);
