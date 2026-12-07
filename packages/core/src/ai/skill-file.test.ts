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
  prompt: 'Rewrite the text. Answer in {language}.\nKeep {"json": true} examples.\n',
};

describe("skill files", () => {
  it("round-trips through serialize and parse", () => {
    const text = serializeSkillFile(skill);
    expect(text.startsWith("---\npostapad-skill: 1\nid: restyle\n")).toBe(true);
    expect(parseSkillFile(text)).toEqual({ ok: true, skill, warnings: [] });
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
    expect(parseSkillFile(base.replace("postapad-skill: 1", "postapad-skill: 2"))).toEqual({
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
});
