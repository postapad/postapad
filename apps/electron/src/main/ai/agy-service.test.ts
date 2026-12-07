import { basename, delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgyEvent } from "@postapad/core";
import { AGY_CHECKED_VERSION, type AgyStore } from "./agy";
import { agyProviderEnabled, createAgyService, type AgyServiceDeps } from "./agy-service";

const win = process.platform === "win32";
const bin = resolve("agy-bin");
const onPath = join(bin, win ? "agy.exe" : "agy");
const picked = join(bin, win ? "agy2.exe" : "agy2");
const log = { error: () => undefined };

function memStore(
  path: string | null = null,
): AgyStore & { path: string | null; ok: string | null } {
  const s = {
    path,
    ok: null as string | null,
    get: () => s.path,
    set: (p: string) => void (s.path = p),
    confirmed: () => s.ok,
    setConfirmed: (v: string) => void (s.ok = v),
  };
  return s;
}

/** A service whose runner only records what reached it. */
function rig(over: Partial<AgyServiceDeps> & { ver?: string | null } = {}) {
  const { ver, ...rest } = over;
  const versions: string[] = [];
  const events: AgyEvent[] = [];
  const asked: string[] = [];
  let answer = false;
  const store = memStore(onPath);
  const svc = createAgyService({
    file: "unused",
    enabled: true,
    log,
    platform: process.platform,
    env: { PATH: "" },
    isFile: (p) => p === onPath || p === picked,
    store,
    pick: () => Promise.resolve(picked),
    confirm: (_w, v) => {
      asked.push(v);
      return Promise.resolve(answer);
    },
    version: (exe) => {
      versions.push(exe);
      return Promise.resolve(ver === undefined ? AGY_CHECKED_VERSION : ver);
    },
    runner: {
      spawn: (() => {
        throw new Error("unused");
      }) as never,
    },
    ...rest,
  });
  const runner = svc.attach((_o, e) => events.push(e));
  return {
    svc,
    runner,
    store,
    versions,
    events,
    asked,
    setAnswer: (a: boolean) => (answer = a),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("agy service", () => {
  it("reports only the file name, from the stored choice before PATH", async () => {
    const store = memStore();
    const svc = createAgyService({
      file: "unused",
      enabled: true,
      log,
      platform: process.platform,
      env: { PATH: ["x", bin].join(delimiter) },
      isFile: (p) => p === onPath || p === picked,
      store,
      pick: () => Promise.resolve(picked),
      confirm: () => Promise.resolve(false),
      version: (exe) => Promise.resolve(exe === picked ? "9.9.9" : AGY_CHECKED_VERSION),
    });
    expect(await svc.status()).toEqual({
      enabled: true,
      available: true,
      name: basename(onPath),
      version: null,
      checkedVersion: AGY_CHECKED_VERSION,
      confirmed: false,
    });
    expect(await svc.choose(1)).toEqual({
      enabled: true,
      available: true,
      name: basename(picked),
      version: "9.9.9",
      checkedVersion: AGY_CHECKED_VERSION,
      confirmed: false,
    });
    expect(store.path).toBe(picked);
  });

  it("never starts the program for status(); only check, choose and runs read the version", async () => {
    const r = rig();
    await r.svc.status();
    await r.svc.status();
    expect(r.versions).toEqual([]);
    expect((await r.svc.check()).version).toBe(AGY_CHECKED_VERSION);
    expect(r.versions).toEqual([onPath]);
    expect((await r.svc.status()).confirmed).toBe(true);
  });

  it("refuses runs of an unchecked version until the user allows that exact version", async () => {
    const r = rig({ ver: "1.6.0" });
    r.runner.run(1, { id: 1, prompt: "x" });
    await flush();
    expect(r.events.at(-1)).toMatchObject({ id: 1, t: "error", kind: "config" });
    expect((r.events.at(-1) as { message: string }).message).toContain("not been checked");

    r.setAnswer(false);
    expect((await r.svc.confirm(1)).confirmed).toBe(false);
    expect(r.asked).toEqual(["1.6.0"]);
    expect(r.store.ok).toBeNull();

    r.setAnswer(true);
    expect((await r.svc.confirm(1)).confirmed).toBe(true);
    expect(r.store.ok).toBe("1.6.0");
    const before = r.events.length;
    r.runner.run(1, { id: 2, prompt: "x" });
    await flush();
    // Allowed now: it reaches the runner (which fails here only because spawn is stubbed out).
    expect(r.events.slice(before).some((e) => e.t === "error" && e.kind === "config")).toBe(false);
  });

  it("runs the program that was version-checked even if another is chosen meanwhile", async () => {
    const spawned: string[] = [];
    const r = rig({
      runner: {
        spawn: ((exe: string) => {
          spawned.push(exe);
          throw new Error("stub");
        }) as never,
      },
    });
    r.runner.run(1, { id: 1, prompt: "x" });
    r.store.path = picked; // the user picks another program while the version is being read
    await flush();
    expect(spawned).toEqual([onPath]);
  });

  it("refuses a version that cannot be read, and never asks about it", async () => {
    const r = rig({ ver: null });
    r.runner.run(1, { id: 1, prompt: "x" });
    await flush();
    expect((r.events.at(-1) as { message: string }).message).toContain("could not be read");
    r.setAnswer(true);
    expect((await r.svc.confirm(1)).confirmed).toBe(false);
    expect(r.asked).toEqual([]);
  });

  it("does not ask when the version is the checked one", async () => {
    const r = rig();
    expect((await r.svc.confirm(1)).confirmed).toBe(true);
    expect(r.asked).toEqual([]);
  });

  it("an abort during the version check means the run never starts", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "x" });
    r.runner.abort(1, 1);
    r.runner.run(2, { id: 1, prompt: "x" });
    r.runner.closeOwner(2);
    await flush();
    expect(r.events).toEqual([]);
  });

  it("keeps the old choice when the picked file cannot be run or the picker is cancelled", async () => {
    const store = memStore();
    let pick: string | null = join(bin, "missing");
    const svc = createAgyService({
      file: "unused",
      enabled: true,
      log,
      platform: process.platform,
      env: { PATH: "" },
      isFile: () => false,
      store,
      pick: () => Promise.resolve(pick),
      confirm: () => Promise.resolve(false),
      version: () => Promise.resolve(null),
    });
    expect((await svc.choose(1)).available).toBe(false);
    pick = null;
    expect((await svc.choose(1)).available).toBe(false);
    expect(store.path).toBeNull();
  });

  it("is offered unless POSTAPAD_AI_AGY=0 switches it off", () => {
    expect(agyProviderEnabled({})).toBe(true);
    expect(agyProviderEnabled({ POSTAPAD_AI_AGY: "1" })).toBe(true);
    expect(agyProviderEnabled({ POSTAPAD_AI_AGY: "0" })).toBe(false);
  });

  it("when disabled: reports it, finds nothing, never opens the picker and never runs", async () => {
    let pickedNow = false;
    const events: AgyEvent[] = [];
    let spawned = 0;
    const svc = createAgyService({
      file: "unused",
      enabled: false,
      log,
      platform: process.platform,
      env: { PATH: bin },
      isFile: () => true,
      store: memStore(onPath),
      pick: () => {
        pickedNow = true;
        return Promise.resolve(onPath);
      },
      confirm: () => Promise.resolve(true),
      version: () => Promise.resolve(AGY_CHECKED_VERSION),
      runner: {
        spawn: (() => {
          spawned++;
          throw new Error("must not spawn");
        }) as never,
      },
    });
    const off = {
      enabled: false,
      available: false,
      name: null,
      version: null,
      checkedVersion: AGY_CHECKED_VERSION,
      confirmed: false,
    };
    expect(await svc.status()).toEqual(off);
    expect(await svc.choose(1)).toEqual(off);
    expect(await svc.confirm(1)).toEqual(off);
    expect(pickedNow).toBe(false);
    const runner = svc.attach((_o, e) => events.push(e));
    runner.run(1, { id: 1, prompt: "hello" });
    expect(spawned).toBe(0);
    expect(events).toEqual([expect.objectContaining({ t: "error", kind: "config" })]);
  });
});
