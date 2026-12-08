import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  MemoryStore,
  StorageError,
  createSkillRegistry,
  resolveChain,
  serializeSkillFile,
  type StorageBackend,
} from "@postapad/core";
import {
  deviceSkillStore,
  getSkillRegistry,
  listRemovedSkills,
  restoreRemovedSkill,
  setRemoteSkillFiles,
  skillStore,
} from "./store";

const hoisted = vi.hoisted(() => ({
  backend: null as object | null,
  ready: true,
  starting: true,
}));
vi.mock("../../notes/store", () => ({
  subscribeNotes: () => () => undefined,
  getNotesState: () => ({ ready: hoisted.ready }),
  notesStarting: () => hoisted.starting,
  getBackend: () => {
    if (!hoisted.backend) throw new Error("not ready");
    return hoisted.backend;
  },
}));

const plugins = vi.hoisted(() => ({
  skills: [] as {
    pluginId: string;
    pluginName: string;
    id: string;
    title: string;
    text: string;
  }[],
  listeners: new Set<() => void>(),
}));
vi.mock("../../plugins/runtime", () => ({
  subscribePluginRuntime: () => () => undefined,
  getPluginRuntime: () => ({
    loader: {
      listSkills: () => plugins.skills,
      subscribe: (fn: () => void) => {
        plugins.listeners.add(fn);
        return () => plugins.listeners.delete(fn);
      },
    },
  }),
}));

class MemStorage {
  m = new Map<string, string>();
  getItem = (k: string) => this.m.get(k) ?? null;
  setItem = (k: string, v: string) => void this.m.set(k, v);
}
let ls: MemStorage;
beforeEach(() => {
  ls = new MemStorage();
  (globalThis as unknown as { localStorage: MemStorage }).localStorage = ls;
});

describe("device skill store", () => {
  it("writes, lists and moves to the trash list without deleting the text", async () => {
    await deviceSkillStore.write("restyle", "text A");
    expect(await deviceSkillStore.list()).toEqual([{ id: "restyle", text: "text A" }]);
    await deviceSkillStore.trash("restyle");
    expect(await deviceSkillStore.list()).toEqual([]);
    const saved = JSON.parse(ls.getItem("postapad:ai-skills")!) as {
      trash: { id: string; text: string }[];
    };
    expect(saved.trash).toMatchObject([{ id: "restyle", text: "text A" }]);
  });
  it("survives damaged storage", async () => {
    ls.setItem("postapad:ai-skills", "{not json");
    expect(await deviceSkillStore.list()).toEqual([]);
  });
});

describe("shipped built-in skills", () => {
  it("are the shipped skills, all valid and the shipped chain resolves", async () => {
    const reg = getSkillRegistry();
    await reg.load();
    expect(reg.listSkills().map((e) => e.skill.id)).toEqual([
      "organize",
      "restyle",
      "find-links",
      "beamer-assist",
      "title",
      "draft-check",
      "draft-check-review",
      "kanban",
      "find-dates",
      "review-to-tasks",
    ]);
    expect(reg.chainProblems().size).toBe(0);
    const chain = resolveChain((id) => reg.getSkill(id)?.skill, reg.getSkill("draft-check")!.skill);
    expect(chain.ok && chain.stages.map((s) => s.id)).toEqual([
      "draft-check",
      "draft-check-review",
    ]);
    expect(reg.getSkill("draft-check-review")?.skill).toMatchObject({ role: "check", retry: 1 });
    const out = Object.fromEntries(reg.listSkills().map((e) => [e.skill.id, e.skill.output]));
    expect(out).toEqual({
      organize: "labels",
      restyle: "edit",
      "find-links": "links",
      "beamer-assist": "note",
      title: "edit",
      "draft-check": "edit",
      "draft-check-review": "text",
      kanban: "labels",
      "find-dates": "edit",
      "review-to-tasks": "note",
    });
  });
  it("an override in the device store wins, and is not a note", async () => {
    const reg = getSkillRegistry();
    const base = reg.getSkill("restyle")!.skill;
    await reg.saveOverride({ ...base, name: "Mine" });
    expect(reg.getSkill("restyle")?.skill.name).toBe("Mine");
    const fresh = createSkillRegistry([serializeSkillFile(base)], deviceSkillStore);
    await fresh.load();
    expect(fresh.getSkill("restyle")?.source).toBe("override");
    await reg.resetOverride("restyle");
    expect(reg.getSkill("restyle")?.source).toBe("builtin");
  });
});

describe("vault skill store", () => {
  let b: StorageBackend;
  beforeEach(() => {
    hoisted.ready = true;
    hoisted.starting = true;
    b = new MemoryBackend({ store: new MemoryStore() });
    hoisted.backend = b;
  });
  it("keeps files byte for byte in .postapad/skills and trashes without losing them", async () => {
    const text = "---\r\npostapad-skill: 1\r\n---\r\n한글";
    await skillStore.write("my-skill", text);
    expect((await b.readVaultFile("skills/my-skill.md")).text).toBe(text);
    expect(await skillStore.list()).toEqual([{ id: "my-skill", text }]);
    await skillStore.write("my-skill", "v2");
    await skillStore.trash("my-skill");
    expect(await skillStore.list()).toEqual([]);
    await expect(skillStore.trash("my-skill")).rejects.toThrow(); // already gone
  });
  it("copies device-local files into the vault once and keeps them in the device trash", async () => {
    await deviceSkillStore.write("restyle", "old text");
    expect(await skillStore.list()).toEqual([{ id: "restyle", text: "old text" }]);
    expect((await b.readVaultFile("skills/restyle.md")).text).toBe("old text");
    expect(await deviceSkillStore.list()).toEqual([]);
    expect(await skillStore.list()).toEqual([{ id: "restyle", text: "old text" }]);
  });
  it("does not retire a device edit whose id already exists in the vault with other text", async () => {
    const mk = (name: string) =>
      serializeSkillFile({ ...getSkillRegistry().getSkill("restyle")!.skill, name });
    await b.writeVaultFile("skills/restyle.md", mk("Vault"), { expectedRev: null });
    await deviceSkillStore.write("restyle", mk("Device"));
    const listed = await skillStore.list();
    expect(listed.map((f) => f.id).sort()).toEqual(["restyle", "restyle-device"]);
    expect(listed.find((f) => f.id === "restyle")?.text).toBe(mk("Vault"));
    expect(listed.find((f) => f.id === "restyle-device")?.text).toContain("name: Device");
    expect(await deviceSkillStore.list()).toEqual([]);
  });
  it("a write over a file changed elsewhere is a conflict and keeps the other version", async () => {
    await skillStore.write("my-skill", "one");
    await skillStore.list();
    await b.writeVaultFile("skills/my-skill.md", "elsewhere", {
      expectedRev: (await b.readVaultFile("skills/my-skill.md")).rev,
    });
    await expect(skillStore.write("my-skill", "mine")).rejects.toThrow();
    expect((await b.readVaultFile("skills/my-skill.md")).text).toBe("elsewhere");
  });
  it("keeps the device copy when the vault write fails", async () => {
    await deviceSkillStore.write("restyle", "old text");
    hoisted.backend = {
      capabilities: { vaultFiles: true },
      listVaultFiles: () => Promise.resolve([]),
      writeVaultFile: () => Promise.reject(new Error("disk full")),
    };
    await skillStore.list();
    expect(await deviceSkillStore.list()).toEqual([{ id: "restyle", text: "old text" }]);
  });
  it("falls back to the device store without a backend", async () => {
    hoisted.backend = null;
    await skillStore.write("x", "t");
    expect(await deviceSkillStore.list()).toEqual([{ id: "x", text: "t" }]);
  });
  it("a window that never opens the vault lists nothing and never writes to the device", async () => {
    hoisted.ready = false;
    hoisted.starting = false;
    expect(await skillStore.list()).toEqual([]);
    await expect(skillStore.write("x", "t")).rejects.toThrow();
    await expect(skillStore.trash("x")).rejects.toThrow();
    expect(await deviceSkillStore.list()).toEqual([]);
  });
  it("the panel window shows the main window's skills, read-only", async () => {
    hoisted.ready = false;
    hoisted.starting = false;
    const base = getSkillRegistry().getSkill("restyle")!.skill;
    const text = serializeSkillFile({ ...base, id: "my-skill", name: "Mine" });
    await setRemoteSkillFiles([{ id: "my-skill", text }]);
    expect(getSkillRegistry().getSkill("my-skill")?.skill.name).toBe("Mine");
    await expect(skillStore.write("my-skill", text)).rejects.toThrow();
    await setRemoteSkillFiles([]);
    expect(getSkillRegistry().getSkill("my-skill")).toBeUndefined();
  });
  it("closed or unavailable storage lists nothing; other errors still surface", async () => {
    const failing = (error: Error) => ({
      capabilities: { vaultFiles: true },
      listVaultFiles: () => Promise.reject(error),
    });
    hoisted.backend = failing(new StorageError("unavailable", "The storage is closed."));
    expect(await skillStore.list()).toEqual([]);
    hoisted.backend = failing(new Error("boom"));
    await expect(skillStore.list()).rejects.toThrow("boom");
  });
  it("trashing an id it never listed is an error, not a silent no-op", async () => {
    await skillStore.list();
    await expect(skillStore.trash("nope")).rejects.toThrow();
  });
  it("migration is idempotent: a rerun reuses the earlier -device copy", async () => {
    const mk = (name: string) =>
      serializeSkillFile({ ...getSkillRegistry().getSkill("restyle")!.skill, name });
    await b.writeVaultFile("skills/restyle.md", mk("Vault"), { expectedRev: null });
    await deviceSkillStore.write("restyle", mk("Device"));
    await skillStore.list();
    // A crash before the device copy was trashed: it is still there on the next run.
    await deviceSkillStore.write("restyle", mk("Device"));
    const ids = (await skillStore.list()).map((f) => f.id).sort();
    expect(ids).toEqual(["restyle", "restyle-device"]);
    expect(await deviceSkillStore.list()).toEqual([]);
  });
  it("migration reuses the -device copy of a long id (the new id is cut to 32 characters)", async () => {
    const id = "a".repeat(30);
    const mk = (name: string) =>
      serializeSkillFile({ ...getSkillRegistry().getSkill("restyle")!.skill, id, name });
    await b.writeVaultFile(`skills/${id}.md`, mk("Vault"), { expectedRev: null });
    await deviceSkillStore.write(id, mk("Device"));
    await skillStore.list();
    await deviceSkillStore.write(id, mk("Device"));
    const ids = (await skillStore.list()).map((f) => f.id);
    expect(ids).toHaveLength(2);
    expect(await deviceSkillStore.list()).toEqual([]);
  });
  it("an invalid device copy of an id the vault has stays on the device", async () => {
    await b.writeVaultFile("skills/restyle.md", "vault text", { expectedRev: null });
    await deviceSkillStore.write("restyle", "not a skill file");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await skillStore.list();
    await skillStore.list();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect(await deviceSkillStore.list()).toEqual([{ id: "restyle", text: "not a skill file" }]);
  });
  it("an older listing that finishes after a write does not restore a stale rev", async () => {
    await skillStore.write("my-skill", "one");
    await skillStore.list();
    const slow = skillStore.list(); // started before the write
    await skillStore.write("my-skill", "two");
    await slow;
    await expect(skillStore.write("my-skill", "three")).resolves.toBeUndefined();
  });
  describe("removed skills", () => {
    const file = (name: string): string =>
      serializeSkillFile({
        id: "my-skill",
        name,
        description: "",
        input: "note",
        output: "text",
        explore: false,
        then: [],
        role: "transform",
        retry: 0,
        prompt: "Do it.",
      });
    const removeOne = async (name: string): Promise<void> => {
      await skillStore.list();
      await skillStore.write("my-skill", file(name));
      await skillStore.list();
      await skillStore.trash("my-skill");
    };
    it("lists a trashed skill and restores it under its own id", async () => {
      await removeOne("First");
      const gone = await listRemovedSkills();
      expect(gone.map((g) => [g.id, g.title])).toEqual([["my-skill", "First"]]);
      expect(await restoreRemovedSkill(gone[0]!)).toBe("my-skill");
      expect((await b.readVaultFile("skills/my-skill.md")).text).toBe(file("First"));
      // Restored: it no longer shows up as removed.
      expect(await listRemovedSkills()).toEqual([]);
    });
    it("keeps both when the id is in use now", async () => {
      await removeOne("Old");
      await skillStore.list();
      await skillStore.write("my-skill", file("New"));
      const gone = await listRemovedSkills();
      const id = await restoreRemovedSkill(gone[0]!);
      expect(id).not.toBe("my-skill");
      expect((await b.readVaultFile("skills/my-skill.md")).text).toBe(file("New"));
      expect((await b.readVaultFile(`skills/${id}.md`)).text).toContain("Old");
    });
    it("lists nothing without vault files and never restores an unreadable file", async () => {
      await skillStore.list();
      await skillStore.write("my-skill", "not a skill file");
      await skillStore.list();
      await skillStore.trash("my-skill");
      const gone = await listRemovedSkills();
      expect(gone).toHaveLength(1);
      await skillStore.list();
      await skillStore.write("my-skill", file("Live"));
      await expect(restoreRemovedSkill(gone[0]!)).rejects.toThrow();
      hoisted.backend = null;
      expect(await listRemovedSkills()).toEqual([]);
    });
  });
});

describe("plugin skills in the app registry", () => {
  const text = serializeSkillFile({
    id: "x",
    name: "X",
    description: "",
    input: "selection",
    output: "text",
    explore: false,
    then: [],
    role: "transform",
    retry: 0,
    prompt: "Do it.",
  });
  const skill = { pluginId: "demo", pluginName: "Demo", id: "do", title: "Do it", text };

  it("lists a running plugin's skills and drops them when the plugin stops", async () => {
    const reg = getSkillRegistry();
    plugins.skills = [skill];
    plugins.listeners.forEach((fn) => fn());
    await reg.load();
    expect(reg.getSkill("p-demo-do")).toMatchObject({
      source: "plugin",
      plugin: { id: "demo", name: "Demo" },
    });
    plugins.skills = [];
    plugins.listeners.forEach((fn) => fn());
    expect(reg.getSkill("p-demo-do")).toBeUndefined();
  });

  it("keeps a copy in the device store after the plugin is gone", async () => {
    hoisted.backend = null; // the device store keeps the files
    hoisted.ready = true;
    hoisted.starting = true;
    const reg = getSkillRegistry();
    plugins.skills = [skill];
    plugins.listeners.forEach((fn) => fn());
    await reg.load();
    const id = await reg.copyPluginSkill("p-demo-do");
    plugins.skills = [];
    plugins.listeners.forEach((fn) => fn());
    expect(reg.getSkill(id)?.source).toBe("user");
    expect(reg.getSkill("p-demo-do")).toBeUndefined();
  });
});
