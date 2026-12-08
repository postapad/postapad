// Skill registry (SK-3, SK-5): built-in skills merged with user files. A user file with a built-in's id overrides it
// ("override"); any other valid id is a user skill. "Reset" moves the override to the store's trash, never deletes
// Pure: the files live behind a `SkillStore` the app provides.
import { isReservedFileStem } from "../storage/validate";
import { isAiId } from "./config";
import { chainProblems, type ChainProblem } from "./skill-chain";
import { parseSkillFile, serializeSkillFile } from "./skill-file";
import type { AiSkillDef } from "./types";

/** One stored skill file. */
export interface SkillFileEntry {
  id: string;
  text: string;
}

/** Where user skill files live (the vault's `.postapad/skills/` or a device store). */
export interface SkillStore {
  /** Every stored skill file (not the trash). */
  list(): Promise<readonly SkillFileEntry[]>;
  /** Creates or replaces the file of `id`. */
  write(id: string, text: string): Promise<void>;
  /** Moves the file of `id` to the trash; a missing file is a no-op. */
  trash(id: string): Promise<void>;
}

export type SkillSource = "builtin" | "override" | "user";

export interface SkillEntry {
  skill: AiSkillDef;
  source: SkillSource;
  /** The built-in this entry overrides (or is); null for a user skill. */
  builtin: AiSkillDef | null;
}

/** Editable fields, for per-field reset. */
export const SKILL_FIELDS = ["name", "description", "prompt"] as const;
export type SkillField = (typeof SKILL_FIELDS)[number];

export interface SkillRegistry {
  /** Reads the store; resolves when `listSkills` is current. Call again to pick up outside changes. */
  load(): Promise<void>;
  listSkills(): readonly SkillEntry[];
  getSkill(id: string): SkillEntry | undefined;
  /** Chains that cannot run (unknown stage, cycle, too many stages, ...), by the id of the skill that starts them. */
  chainProblems(): ReadonlyMap<string, ChainProblem>;
  /** Ids of stored files that could not be read (kept untouched). */
  invalidFiles(): readonly string[];
  /** Saves `def` as an override (built-in id) or user skill. Saving a copy identical to its built-in resets instead. */
  saveOverride(def: AiSkillDef): Promise<void>;
  /** Moves the override of `id` to the trash; the built-in applies again. A user skill moves to the trash too. */
  resetOverride(id: string): Promise<void>;
  /** Sets one field back to the built-in value (saves, or resets when nothing differs any more). */
  resetField(id: string, field: SkillField): Promise<void>;
  onChange(fn: () => void): () => void;
}

export const sameSkill = (a: AiSkillDef, b: AiSkillDef): boolean =>
  a.id === b.id &&
  a.name === b.name &&
  a.description === b.description &&
  a.input === b.input &&
  a.output === b.output &&
  a.explore === b.explore &&
  (a.web === true) === (b.web === true) &&
  a.role === b.role &&
  a.retry === b.retry &&
  a.then.length === b.then.length &&
  a.then.every((id, i) => id === b.then[i]) &&
  a.prompt === b.prompt;

/** True for fields whose value differs from the built-in. */
export const differsFromBuiltin = (e: SkillEntry, field: SkillField): boolean =>
  e.builtin !== null && e.skill[field] !== e.builtin[field];

/** A free id for a new user skill, derived from `name` (`my-skill`, `my-skill-2`, ...). */
export function newSkillId(name: string, taken: ReadonlySet<string>): string {
  const slug =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/g, "") || "skill";
  let id = slug;
  for (let n = 2; taken.has(id) || isReservedFileStem(id); n++) id = `${slug}-${String(n)}`;
  return id;
}

export function createSkillRegistry(
  builtinTexts: readonly string[],
  store: SkillStore,
): SkillRegistry {
  const builtins = new Map<string, AiSkillDef>();
  for (const text of builtinTexts) {
    const r = parseSkillFile(text);
    if (r.ok) builtins.set(r.skill.id, r.skill);
  }
  let entries: SkillEntry[] = [...builtins.values()].map((skill) => ({
    skill,
    source: "builtin",
    builtin: skill,
  }));
  let invalid: string[] = [];
  let problems = new Map<string, ChainProblem>();
  const listeners = new Set<() => void>();
  const emit = (): void => listeners.forEach((fn) => fn());

  let loadGen = 0;
  let latest: Promise<void> = Promise.resolve();
  const load = (): Promise<void> => {
    latest = runLoad(++loadGen);
    return latest;
  };
  const runLoad = async (mine: number): Promise<void> => {
    const files = await store.list();
    // A newer load is in flight and decides the list; this caller waits for it.
    if (mine !== loadGen) return latest;
    const merged = new Map<string, SkillEntry>();
    for (const [id, skill] of builtins)
      merged.set(id, { skill, source: "builtin", builtin: skill });
    const bad: string[] = [];
    for (const f of files) {
      const r = parseSkillFile(f.text);
      // The file name is the id: a file whose header says otherwise is not trusted.
      if (!r.ok || r.skill.id !== f.id) {
        bad.push(f.id);
        continue;
      }
      const builtin = builtins.get(f.id) ?? null;
      merged.set(f.id, { skill: r.skill, source: builtin ? "override" : "user", builtin });
    }
    const builtinOrder = [...builtins.keys()];
    entries = [...merged.values()].sort((a, b) => {
      const ia = builtinOrder.indexOf(a.skill.id);
      const ib = builtinOrder.indexOf(b.skill.id);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
      return a.skill.id < b.skill.id ? -1 : 1;
    });
    invalid = bad;
    problems = chainProblems(entries.map((e) => e.skill));
    emit();
  };

  const reg: SkillRegistry = {
    load,
    listSkills: () => entries,
    getSkill: (id) => entries.find((e) => e.skill.id === id),
    chainProblems: () => problems,
    invalidFiles: () => invalid,
    async saveOverride(def) {
      if (!isAiId(def.id)) throw new Error("bad skill id");
      const text = serializeSkillFile(def);
      const parsed = parseSkillFile(text);
      if (!parsed.ok) throw new Error(parsed.error);
      const builtin = builtins.get(def.id);
      if (builtin && sameSkill(builtin, parsed.skill)) return reg.resetOverride(def.id);
      await store.write(def.id, text);
      await load();
    },
    async resetOverride(id) {
      await store.trash(id);
      await load();
    },
    async resetField(id, field) {
      const e = reg.getSkill(id);
      if (!e?.builtin) return;
      await reg.saveOverride({ ...e.skill, [field]: e.builtin[field] });
    },
    onChange(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
  return reg;
}
