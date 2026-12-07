import { basename, delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agyProviderEnabled, createAgyService } from "./agy-service";

const win = process.platform === "win32";
const bin = resolve("agy-bin");
const onPath = join(bin, win ? "agy.exe" : "agy");
const picked = join(bin, win ? "agy2.exe" : "agy2");
const log = { error: () => undefined };

describe("agy service", () => {
  it("reports only the file name, from the stored choice before PATH", async () => {
    let stored: string | null = null;
    const svc = createAgyService({
      file: "unused",
      enabled: true,
      log,
      platform: process.platform,
      env: { PATH: ["x", bin].join(delimiter) },
      isFile: (p) => p === onPath || p === picked,
      store: { get: () => stored, set: (p) => void (stored = p) },
      pick: () => Promise.resolve(picked),
    });
    expect(svc.status()).toEqual({ enabled: true, available: true, name: basename(onPath) });
    expect(await svc.choose(1)).toEqual({
      enabled: true,
      available: true,
      name: basename(picked),
    });
    expect(stored).toBe(picked);
  });

  it("keeps the old choice when the picked file cannot be run or the picker is cancelled", async () => {
    let stored: string | null = null;
    let pick: string | null = join(bin, "missing");
    const svc = createAgyService({
      file: "unused",
      enabled: true,
      log,
      platform: process.platform,
      env: { PATH: "" },
      isFile: () => false,
      store: { get: () => stored, set: (p) => void (stored = p) },
      pick: () => Promise.resolve(pick),
    });
    expect((await svc.choose(1)).available).toBe(false);
    pick = null;
    expect((await svc.choose(1)).available).toBe(false);
    expect(stored).toBeNull();
  });

  it("is enabled only for an unpackaged app with POSTAPAD_AI_AGY=1", () => {
    expect(agyProviderEnabled(false, { POSTAPAD_AI_AGY: "1" })).toBe(true);
    expect(agyProviderEnabled(true, { POSTAPAD_AI_AGY: "1" })).toBe(false);
    expect(agyProviderEnabled(false, {})).toBe(false);
    expect(agyProviderEnabled(false, { POSTAPAD_AI_AGY: "true" })).toBe(false);
  });

  it("when disabled: reports it, finds nothing, never opens the picker and never runs", async () => {
    let picked2 = false;
    const events: { t: string; kind?: string }[] = [];
    let spawned = 0;
    const svc = createAgyService({
      file: "unused",
      enabled: false,
      log,
      platform: process.platform,
      env: { PATH: bin },
      isFile: () => true,
      store: { get: () => onPath, set: () => undefined },
      pick: () => {
        picked2 = true;
        return Promise.resolve(onPath);
      },
      runner: {
        spawn: (() => {
          spawned++;
          throw new Error("must not spawn");
        }) as never,
      },
    });
    expect(svc.status()).toEqual({ enabled: false, available: false, name: null });
    expect(await svc.choose(1)).toEqual({ enabled: false, available: false, name: null });
    expect(picked2).toBe(false);
    const runner = svc.attach((_o, e) => events.push(e));
    runner.run(1, { id: 1, prompt: "hello" });
    expect(spawned).toBe(0);
    expect(events).toEqual([expect.objectContaining({ t: "error", kind: "config" })]);
  });
});
