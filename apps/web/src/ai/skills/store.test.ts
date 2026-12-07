import { beforeEach, describe, expect, it } from "vitest";
import { createSkillRegistry, serializeSkillFile } from "@postapad/core";
import { deviceSkillStore, getSkillRegistry } from "./store";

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
  it("are the five shipped skills, all valid", async () => {
    const reg = getSkillRegistry();
    await reg.load();
    expect(reg.listSkills().map((e) => e.skill.id)).toEqual([
      "organize",
      "restyle",
      "find-links",
      "beamer-assist",
      "title",
    ]);
    const out = Object.fromEntries(reg.listSkills().map((e) => [e.skill.id, e.skill.output]));
    expect(out).toEqual({
      organize: "labels",
      restyle: "edit",
      "find-links": "links",
      "beamer-assist": "note",
      title: "edit",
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
