import { describe, expect, it } from "vitest";
import {
  createSkillRegistry,
  newSkillId,
  pluginSkillId,
  PLUGIN_SKILL_MAX_CHARS,
  type PluginSkillFile,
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

describe("plugin skills", () => {
  const pf = (over: Partial<PluginSkillFile> = {}): PluginSkillFile => ({
    pluginId: "kanban",
    pluginName: "Kanban",
    localId: "cards",
    title: "Make cards",
    text: serializeSkillFile(def("whatever", { name: "Inner name" })),
    ...over,
  });

  it("lists plugin skills after the others, read-only and marked with the plugin", async () => {
    const m = memStore();
    m.files.set("mine", serializeSkillFile(def("mine")));
    const reg = createSkillRegistry(builtins, m.store);
    reg.setPluginSkills([pf()]);
    await reg.load();
    const list = reg.listSkills();
    expect(list.map((e) => [e.skill.id, e.source])).toEqual([
      ["organize", "builtin"],
      ["restyle", "builtin"],
      ["mine", "user"],
      ["p-kanban-cards", "plugin"],
    ]);
    const p = list[3]!;
    expect(p.plugin).toEqual({ id: "kanban", name: "Kanban" });
    expect(p.skill.name).toBe("Make cards");
    expect(p.builtin).toBeNull();
  });

  it("removes the plugin's skills when the list is emptied and keeps copies", async () => {
    const m = memStore();
    const reg = createSkillRegistry(builtins, m.store);
    reg.setPluginSkills([pf()]);
    await reg.load();
    const copy = await reg.copyPluginSkill("p-kanban-cards");
    reg.setPluginSkills([]);
    expect(reg.listSkills().map((e) => e.skill.id)).toEqual(["organize", "restyle", copy]);
    expect(reg.getSkill(copy)?.source).toBe("user");
  });

  it("copies without overwriting: a taken id gets a new one", async () => {
    const m = memStore();
    m.files.set("make-cards", serializeSkillFile(def("make-cards", { prompt: "Mine" })));
    const reg = createSkillRegistry(builtins, m.store);
    reg.setPluginSkills([pf()]);
    await reg.load();
    const a = await reg.copyPluginSkill("p-kanban-cards");
    const b = await reg.copyPluginSkill("p-kanban-cards");
    expect([a, b]).toEqual(["make-cards-2", "make-cards-3"]);
    expect(m.files.get("make-cards")).toContain("Mine");
    expect(reg.getSkill(a)?.skill.prompt).toBe("Prompt whatever");
  });

  it("refuses to copy something that is not a plugin skill", async () => {
    const reg = createSkillRegistry(builtins, memStore().store);
    await reg.load();
    await expect(reg.copyPluginSkill("organize")).rejects.toThrow();
  });

  it("ignores invalid, oversized and chain-only plugin text; never overrides a built-in", async () => {
    const reg = createSkillRegistry(builtins, memStore().store);
    reg.setPluginSkills([
      pf({ localId: "bad", text: "no header" }),
      pf({ localId: "big", text: "x".repeat(PLUGIN_SKILL_MAX_CHARS + 1) }),
      pf({ localId: "prev", text: serializeSkillFile(def("prev", { input: "previous" })) }),
      pf({
        localId: "chain",
        text: serializeSkillFile(def("chain", { then: ["restyle"], role: "check", retry: 1 })),
      }),
      pf({ pluginId: "x", localId: "organize", text: serializeSkillFile(def("organize")) }),
    ]);
    await reg.load();
    const ids = reg.listSkills().map((e) => e.skill.id);
    expect(ids).toEqual(["organize", "restyle", "p-kanban-chain", "p-x-organize"]);
    const chain = reg.getSkill("p-kanban-chain")!.skill;
    expect([chain.then, chain.role, chain.retry]).toEqual([[], "transform", 0]);
    expect(reg.getSkill("organize")?.source).toBe("builtin");
  });

  it("never lets a plugin skill search the web; a copy starts with web search off", async () => {
    const m = memStore();
    const reg = createSkillRegistry(builtins, m.store);
    const text = serializeSkillFile(def("w", { web: true, explore: true }));
    expect(text).toContain("web: true");
    reg.setPluginSkills([pf({ text })]);
    await reg.load();
    const p = reg.getSkill("p-kanban-cards")!.skill;
    expect(p.web).toBeUndefined();
    expect(p.explore).toBe(true);
    const copy = await reg.copyPluginSkill("p-kanban-cards");
    expect(m.files.get(copy)).not.toContain("web: true");
    expect(reg.getSkill(copy)?.skill.web).toBeUndefined();
  });

  it("keeps plugin ids valid, unique and at most 40 characters", () => {
    const long = pluginSkillId("a".repeat(40), "Some.Long_Local-Id");
    expect(long).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/);
    expect(long).not.toBe(pluginSkillId("a".repeat(40), "Some.Long_Local-Id2"));
    expect(pluginSkillId("kanban", "Cards.v2")).toBe("p-kanban-cards-v2");
  });

  it("does not run anything: plugin text with code-looking content stays plain prompt text", async () => {
    const reg = createSkillRegistry([], memStore().store);
    reg.setPluginSkills([
      pf({
        text: serializeSkillFile(
          def("x", { prompt: "<script>alert(1)</script> ${process.exit()}" }),
        ),
      }),
    ]);
    await reg.load();
    expect(reg.getSkill("p-kanban-cards")?.skill.prompt).toBe(
      "<script>alert(1)</script> ${process.exit()}",
    );
  });
});
