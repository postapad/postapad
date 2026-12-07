import { describe, expect, it } from "vitest";
import {
  createSkillRegistry,
  newSkillId,
  type SkillFileEntry,
  type SkillStore,
} from "./skill-registry";
import { serializeSkillFile } from "./skill-file";
import type { AiSkillDef } from "./types";

const def = (id: string, over: Partial<AiSkillDef> = {}): AiSkillDef => ({
  id,
  name: `Name ${id}`,
  description: "d",
  input: "note",
  output: "text",
  explore: false,
  then: [],
  role: "transform",
  retry: 0,
  prompt: `Prompt ${id}`,
  ...over,
});

function memStore() {
  const files = new Map<string, string>();
  const trashed: SkillFileEntry[] = [];
  const store: SkillStore = {
    list: async () => [...files].map(([id, text]) => ({ id, text })),
    write: async (id, text) => void files.set(id, text),
    trash: async (id) => {
      const text = files.get(id);
      if (text === undefined) return;
      files.delete(id);
      trashed.push({ id, text });
    },
  };
  return { files, trashed, store };
}

const builtins = [def("organize"), def("restyle")].map(serializeSkillFile);

describe("skill registry", () => {
  it("lists built-ins without any file", async () => {
    const reg = createSkillRegistry(builtins, memStore().store);
    expect(reg.listSkills().map((e) => e.skill.id)).toEqual(["organize", "restyle"]);
    await reg.load();
    expect(reg.listSkills().every((e) => e.source === "builtin")).toBe(true);
  });

  it("merges overrides by id and adds user skills after the built-ins", async () => {
    const m = memStore();
    m.files.set("restyle", serializeSkillFile(def("restyle", { name: "Mine" })));
    m.files.set("zeta", serializeSkillFile(def("zeta")));
    m.files.set("alpha", serializeSkillFile(def("alpha")));
    const reg = createSkillRegistry(builtins, m.store);
    await reg.load();
    expect(reg.listSkills().map((e) => [e.skill.id, e.source])).toEqual([
      ["organize", "builtin"],
      ["restyle", "override"],
      ["alpha", "user"],
      ["zeta", "user"],
    ]);
    expect(reg.getSkill("restyle")?.skill.name).toBe("Mine");
    expect(reg.getSkill("restyle")?.builtin?.name).toBe("Name restyle");
  });

  it("ignores unreadable files and files whose header id differs from the file name", async () => {
    const m = memStore();
    m.files.set("organize", "not a skill");
    m.files.set("other", serializeSkillFile(def("third")));
    const reg = createSkillRegistry(builtins, m.store);
    await reg.load();
    expect(reg.getSkill("organize")?.source).toBe("builtin");
    expect([...reg.invalidFiles()].sort()).toEqual(["organize", "other"]);
    expect(m.files.size).toBe(2); // left untouched
  });

  it("saves an override and resets it to the trash, never deleting", async () => {
    const m = memStore();
    const reg = createSkillRegistry(builtins, m.store);
    await reg.load();
    let changes = 0;
    reg.onChange(() => changes++);
    await reg.saveOverride(def("organize", { prompt: "Changed" }));
    expect(reg.getSkill("organize")?.source).toBe("override");
    expect(m.files.has("organize")).toBe(true);
    await reg.resetOverride("organize");
    expect(reg.getSkill("organize")?.source).toBe("builtin");
    expect(m.files.has("organize")).toBe(false);
    expect(m.trashed.map((t) => t.id)).toEqual(["organize"]);
    expect(m.trashed[0]!.text).toContain("Changed");
    expect(changes).toBe(2);
  });

  it("resets one field; the last reset removes the override", async () => {
    const m = memStore();
    const reg = createSkillRegistry(builtins, m.store);
    await reg.load();
    await reg.saveOverride(def("restyle", { name: "Mine", prompt: "Mine too" }));
    await reg.resetField("restyle", "name");
    expect(reg.getSkill("restyle")?.skill).toMatchObject({
      name: "Name restyle",
      prompt: "Mine too",
    });
    await reg.resetField("restyle", "prompt");
    expect(reg.getSkill("restyle")?.source).toBe("builtin");
    expect(m.trashed).toHaveLength(1);
  });

  it("creates and trashes user skills; refuses bad ids", async () => {
    const m = memStore();
    const reg = createSkillRegistry(builtins, m.store);
    await reg.saveOverride(def("my-skill"));
    expect(reg.getSkill("my-skill")?.source).toBe("user");
    await expect(reg.saveOverride(def("Bad Id"))).rejects.toThrow();
    await reg.resetOverride("my-skill");
    expect(reg.getSkill("my-skill")).toBeUndefined();
    expect(m.trashed.map((t) => t.id)).toEqual(["my-skill"]);
  });

  it("derives free ids for new skills", () => {
    expect(newSkillId("My Skill!", new Set())).toBe("my-skill");
    expect(newSkillId("My Skill", new Set(["my-skill"]))).toBe("my-skill-2");
    expect(newSkillId("요약", new Set())).toBe("skill");
  });
});

describe("overlapping loads", () => {
  it("the newest listing wins even when an older one finishes last", async () => {
    const lists: ((f: SkillFileEntry[]) => void)[] = [];
    const store: SkillStore = {
      list: () => new Promise((res) => lists.push(res)),
      write: () => Promise.resolve(),
      trash: () => Promise.resolve(),
    };
    const reg = createSkillRegistry([], store);
    const first = reg.load();
    const second = reg.load();
    lists[1]!([{ id: "new-one", text: serializeSkillFile(def("new-one")) }]);
    lists[0]!([{ id: "old-one", text: serializeSkillFile(def("old-one")) }]);
    await Promise.all([first, second]);
    expect(reg.listSkills().map((e) => e.skill.id)).toEqual(["new-one"]);
  });
});
