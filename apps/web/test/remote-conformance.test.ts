// The remote storage backend against a real `postapad serve`: the whole storage conformance suite over the server's
// `rpc` channel, then what only a server has (invites, roles, hidden capabilities, lost links and sessions).
// Build the binary first: `cargo build -p postapad-cli --features server` (or set POSTAPAD_BIN).
import { afterAll, describe, expect, it } from "vitest";
import { defineStorageConformance } from "@postapad/core/storage/conformance";
import {
  RemoteServerError,
  openRemoteBackend,
  redeemServerInvite,
  type RemoteBackend,
} from "../src/storage/remote-backend";
import {
  createInvite,
  joinNewVault,
  locateServerBinary,
  newDevice,
  newVaultId,
  nodeDeps,
  probeServerBinary,
  remoteHarness,
  restartServer,
  startServer,
  stopServer,
  type ServerProcess,
} from "./remote-server-harness";

const { path: bin, tried } = locateServerBinary();
const SUITE_TIMEOUT_MS = 120_000;
// A binary without the server (built without `--features server`) counts like a missing binary.
const problem = bin === null ? null : await probeServerBinary(bin);

if ((bin === null || problem !== null) && process.env.CI) {
  // CI never skips: a missing server build is a broken pipeline.
  describe("remote conformance", () => {
    it("needs the server binary", () => {
      expect.fail(
        problem === null
          ? `server binary not found at ${tried}; CI must build it (--features server) before the tests`
          : `the binary at ${tried} cannot run the server: ${problem}`,
      );
    });
  });
} else if (bin === null || problem !== null) {
  console.warn(
    `[remote] conformance against postapad serve is SKIPPED: ${
      problem === null
        ? `no binary at ${tried}`
        : `the binary at ${tried} has no server (${problem})`
    }. Run \`cargo build -p postapad-cli --features server\` or set POSTAPAD_BIN.`,
  );
  describe.skip(`remote conformance (skipped: no server binary at ${tried})`, () => {
    it("is skipped", () => undefined);
  });
} else {
  const server: ServerProcess = await startServer(bin);
  afterAll(async () => {
    await stopServer(server);
  });

  defineStorageConformance("remote conformance", remoteHarness(server), {
    describe,
    it: (name, fn) => {
      it(name, fn, SUITE_TIMEOUT_MS);
    },
    todo: (name) => {
      it.todo(name);
    },
  });

  const opened: RemoteBackend[] = [];
  const open = async (
    who: Awaited<ReturnType<typeof joinNewVault>>,
    deps = nodeDeps(server),
  ): Promise<RemoteBackend> => {
    const b = await openRemoteBackend(deps, who.device, {
      serverPublic: server.publicKey,
      vault: who.vault,
    });
    opened.push(b);
    return b;
  };
  afterAll(async () => {
    for (const b of opened) await b.close();
  });

  const noteText = (id: string, body: string): string =>
    `---\nid: ${id}\ncreated: 2026-12-05T10:00:00+09:00\nupdated: 2026-12-05T10:00:00+09:00\npostapad: 1\n---\n${body}`;
  const NOTE = noteText("01JD0000000000000000000000", "Remote\n\nbody\n");

  describe("remote backend", () => {
    it("hides what remote access does not serve", async () => {
      const b = await open(await joinNewVault(server, nodeDeps(server)));
      expect(b.capabilities.kind).toBe("remote");
      expect(b.capabilities.folders).toBe(false);
      expect(b.capabilities.ledger).toBe(false);
      expect(b.capabilities.externalChanges).toBe(true);
      expect("listAllBlobs" in b).toBe(false);
      expect("ledgerStatus" in b).toBe(false);
      expect(b.role).toBe("owner");
      expect(b.readOnly).toBe(false);
    });

    it("refuses a wrong invite code and then the right one on the same attempt budget", async () => {
      const deps = nodeDeps(server);
      const vault = newVaultId();
      const code = await createInvite(server, vault);
      const device = newDevice();
      const wrong = code.startsWith("A") ? `B${code.slice(1)}` : `A${code.slice(1)}`;
      await expect(
        redeemServerInvite(deps, device, {
          serverPublic: server.publicKey,
          code: wrong,
          name: "x",
        }),
      ).rejects.toMatchObject({ code: "invite-rejected" });
      // A new attempt (a new link) may try again; the right code still works once.
      const r = await redeemServerInvite(deps, device, {
        serverPublic: server.publicKey,
        code,
        name: "x",
      });
      expect(r.vaults[vault]).toBe("owner");
      await expect(
        redeemServerInvite(deps, newDevice(), { serverPublic: server.publicKey, code, name: "y" }),
      ).rejects.toMatchObject({ code: "invite-rejected" });
    });

    it("refuses a server whose key is not the pinned one", async () => {
      const deps = nodeDeps(server);
      const code = await createInvite(server, newVaultId());
      const who = await joinNewVault(server, deps);
      const other = newDevice().noisePublic;
      const e = await redeemServerInvite(deps, newDevice(), {
        serverPublic: other,
        code,
        name: "x",
      }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RemoteServerError);
      expect((e as RemoteServerError).code).toBe("wrong-server");
      // Answered from the server's public info before any handshake, whatever the two ends' handshake roles.
      let connects = 0;
      const counted: typeof deps = {
        ...deps,
        connect: (opening) => {
          connects++;
          return deps.connect(opening);
        },
      };
      await expect(
        openRemoteBackend(counted, who.device, { serverPublic: other, vault: who.vault }),
      ).rejects.toMatchObject({ code: "wrong-server" });
      expect(connects).toBe(0);
    });

    it("an unknown device and a vault it is not a member of are refused", async () => {
      const deps = nodeDeps(server);
      await expect(
        openRemoteBackend(deps, newDevice(), { serverPublic: server.publicKey, vault: "nope" }),
      ).rejects.toMatchObject({ code: "unknown-device" });
      const who = await joinNewVault(server, deps);
      await expect(
        openRemoteBackend(deps, who.device, { serverPublic: server.publicKey, vault: "other" }),
      ).rejects.toMatchObject({ code: "denied" });
    });

    it("a viewer reads but its writes are read-only errors", async () => {
      const deps = nodeDeps(server);
      const owner = await joinNewVault(server, deps);
      const ob = await open(owner);
      await ob.create(NOTE);
      const viewer = await joinNewVault(server, deps, "viewer", owner.vault);
      const vb = await open(viewer);
      expect(vb.readOnly).toBe(true);
      expect((await vb.list()).length).toBe(1);
      await expect(vb.create(noteText("01JD0000000000000000000001", "x\n"))).rejects.toMatchObject({
        code: "read-only",
      });
    });

    it("resumes the same session after a lost link: no reset, nothing lost", async () => {
      const deps = nodeDeps(server);
      const b = await open(await joinNewVault(server, deps), deps);
      const events: string[] = [];
      b.watch((e) => events.push(e.kind));
      const n = await b.create(NOTE);
      const back = new Promise<void>((res) => {
        const off = b.connection.onState((s) => {
          if (s === "open") {
            off();
            res();
          }
        });
      });
      deps.links.at(-1)!.close();
      await back;
      expect(b.connection.epoch).toBe(1);
      expect((await b.read(n.id)).text).toBe(NOTE);
      expect(events).not.toContain("reset");
    });

    it(
      "starts a new session after the server restarted: reset, then everything works",
      async () => {
        const deps = nodeDeps(server);
        const b = await open(await joinNewVault(server, deps), deps);
        const n = await b.create(NOTE);
        const reset = new Promise<void>((res) => {
          b.watch((e) => {
            if (e.kind === "reset") res();
          });
        });
        await restartServer(server);
        await reset;
        expect(b.connection.epoch).toBe(2);
        expect((await b.read(n.id)).text).toBe(NOTE);
        const w = await b.write(n.id, NOTE.replace("body", "after"), { expectedRev: n.rev });
        expect(w.rev).not.toBe(n.rev);
      },
      SUITE_TIMEOUT_MS,
    );

    it("calls made while the server cannot be reached fail at once as unavailable", async () => {
      const deps = nodeDeps(server);
      const b = await open(await joinNewVault(server, deps), deps);
      deps.links.at(-1)!.close();
      await expect(b.list()).rejects.toMatchObject({ code: "unavailable", reason: "offline" });
      await b.close();
      await expect(b.list()).rejects.toMatchObject({ code: "unavailable" });
    });
  });
}
