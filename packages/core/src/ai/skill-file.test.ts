import { describe, expect, it } from "vitest";
import { fillTemplate, parseSkillFile, serializeSkillFile } from "./skill-file";
import type { AiSkillDef } from "./types";

const skill: AiSkillDef = {
  id: "restyle",
  name: "Restyle: my style",
  description: "Rewrite pasted Markdown in my note style",
  input: "selection",
  output: "edit",
  explore: false,
  then: [],
  role: "transform",
  retry: 0,
  prompt: 'Rewrite the text. Answer in {language}.\nKeep {"json": true} examples.\n',
};

describe("skill files", () => {
  it("round-trips through serialize and parse", () => {
    const text = serializeSkillFile(skill);
    expect(text.startsWith("---\npostapad-skill: 1\nid: restyle\n")).toBe(true);
    expect(parseSkillFile(text)).toEqual({ ok: true, skill, warnings: [] });
  });
  it("writes `web: true` only when the skill may search the web, and reads it back", () => {
    expect(serializeSkillFile(skill)).not.toContain("web:");
    const text = serializeSkillFile({ ...skill, web: true });
    expect(text).toContain("explore: false\nweb: true\n---");
    expect(text.startsWith("---\npostapad-skill: 1\n")).toBe(true);
    expect(parseSkillFile(text)).toEqual({
      ok: true,
      skill: { ...skill, web: true },
      warnings: [],
    });
    const off = parseSkillFile(text.replace("web: true", "web: false"));
    expect(off.ok && off.skill.web).toBe(undefined);
  });
  it("reads CRLF files and warns about unknown keys", () => {
    const text = serializeSkillFile({ ...skill, explore: true }).replace(
      "explore: true\n",
      "explore: true\nfuture: 1\n",
    );
    const r = parseSkillFile(text.replace(/\n/g, "\r\n"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.skill.explore).toBe(true);
    expect(r.skill.prompt).toBe(skill.prompt.replace(/\n/g, "\r\n"));
    expect(r.warnings).toEqual(["unknown key: future"]);
  });
  it("refuses files it cannot trust", () => {
    const base = serializeSkillFile(skill);
    expect(parseSkillFile("just text")).toEqual({ ok: false, error: "missing header" });
    expect(parseSkillFile(base.replace("postapad-skill: 1", "postapad-skill: 3"))).toEqual({
      ok: false,
      error: "unsupported version",
    });
    expect(parseSkillFile(base.replace("id: restyle", "id: Re Style"))).toMatchObject({
      error: "bad id",
    });
    expect(parseSkillFile(base.replace("input: selection", "input: web"))).toMatchObject({
      error: "bad input",
    });
    expect(parseSkillFile(base.replace("output: edit", "output: run"))).toMatchObject({
      error: "bad output",
    });
    expect(parseSkillFile(base.replace(skill.prompt, "  \n"))).toMatchObject({
      error: "empty prompt",
    });
    expect(parseSkillFile(base.replace(skill.prompt, "x".repeat(50_001)))).toMatchObject({
      error: "prompt too long",
    });
  });
  it("fills known placeholders only", () => {
    expect(
      fillTemplate('In {language}: {unknown} {"a":1} {language}', { language: "Korean" }),
    ).toBe('In Korean: {unknown} {"a":1} Korean');
    expect(fillTemplate("{constructor}", {})).toBe("{constructor}");
  });
  describe("format 2 (chains)", () => {
    const chain: AiSkillDef = { ...skill, id: "draft", then: ["check-facts", "translate-ko"] };
    it("writes format 2 only when a chain key is used and reads it back", () => {
      const text = serializeSkillFile(chain);
      expect(text).toContain("postapad-skill: 2\n");
      expect(text).toContain("then: [check-facts, translate-ko]\n");
      expect(parseSkillFile(text)).toEqual({ ok: true, skill: chain, warnings: [] });
      const stage: AiSkillDef = {
        ...skill,
        id: "check-facts",
        input: "previous",
        role: "check",
        retry: 1,
      };
      expect(parseSkillFile(serializeSkillFile(stage))).toEqual({
        ok: true,
        skill: stage,
        warnings: [],
      });
      expect(serializeSkillFile(skill)).toContain("postapad-skill: 1\n");
    });
    it("reads block lists and a single id", () => {
      const base = serializeSkillFile(chain);
      const block = base.replace(
        "then: [check-facts, translate-ko]",
        "then:\n  - check-facts\n  - translate-ko",
      );
      expect(parseSkillFile(block)).toMatchObject({
        ok: true,
        skill: { then: ["check-facts", "translate-ko"] },
      });
      const one = base.replace("then: [check-facts, translate-ko]", "then: check-facts");
      expect(parseSkillFile(one)).toMatchObject({ ok: true, skill: { then: ["check-facts"] } });
    });
    it("refuses bad chain keys", () => {
      const base = serializeSkillFile(chain);
      expect(parseSkillFile(base.replace("check-facts", "Bad Id"))).toEqual({
        ok: false,
        error: "bad then",
      });
      expect(parseSkillFile(base.replace("then:", "role: nope\nthen:"))).toEqual({
        ok: false,
        error: "bad role",
      });
      expect(parseSkillFile(base.replace("then:", "retry: 2\nthen:"))).toEqual({
        ok: false,
        error: "bad retry",
      });
    });
    it("keeps format 1 files unchanged: chain keys in them are ignored with a warning", () => {
      const v1 = serializeSkillFile(skill).replace(
        "explore: false\n",
        "explore: false\nthen: [x]\nrole: check\n",
      );
      const r = parseSkillFile(v1);
      expect(r).toMatchObject({ ok: true, skill: { then: [], role: "transform" } });
      expect(r.ok && r.warnings).toEqual(
        expect.arrayContaining(["unknown key: then", "unknown key: role"]),
      );
      expect(
        parseSkillFile(serializeSkillFile(skill).replace("input: selection", "input: previous")),
      ).toEqual({ ok: false, error: "bad input" });
    });
  });
});
