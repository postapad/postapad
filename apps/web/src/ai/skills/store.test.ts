import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  MemoryStore,
  createSkillRegistry,
  resolveChain,
  serializeSkillFile,
  type StorageBackend,
} from "@postapad/core";
import { deviceSkillStore, getSkillRegistry, skillStore } from "./store";

const hoisted = vi.hoisted(() => ({ backend: null as object | null }));
vi.mock("../../notes/store", () => ({
  subscribeNotes: () => () => undefined,
  getNotesState: () => ({ ready: true }),
  getBackend: () => {
    if (!hoisted.backend) throw new Error("not ready");
    return hoisted.backend;
  },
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
    await skillStore.trash("my-skill"); // missing: no-op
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
});
