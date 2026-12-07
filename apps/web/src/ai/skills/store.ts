// Skills: the registry the app uses. Built-in skill files ship with the app (`builtin/*.md`); the user's overrides and
// own skills live in a per-device store (key `postapad:ai-skills`) behind the core `SkillStore` port. A reset moves
// the file to the store's trash list, nothing is deleted outright, so it can be restored. The port lets a `.postapad/skills/` vault store
// replace this one without touching the registry or the editor.
import {
  createSkillRegistry,
  type SkillFileEntry,
  type SkillRegistry,
  type SkillStore,
} from "@postapad/core";

const KEY = "postapad:ai-skills";

interface Saved {
  files: Record<string, string>;
  trash: { id: string; text: string; at: number }[];
}

function read(): Saved {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (typeof raw === "object" && raw !== null) {
      const o = raw as Partial<Saved>;
      const files: Record<string, string> = {};
      for (const [k, v] of Object.entries(o.files ?? {})) if (typeof v === "string") files[k] = v;
      return { files, trash: Array.isArray(o.trash) ? o.trash : [] };
    }
  } catch {
    // no storage or damaged: start empty
  }
  return { files: {}, trash: [] };
}

function write(s: Saved): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    throw new Error("Could not save the skill on this device.");
  }
}

export const deviceSkillStore: SkillStore = {
  list: (): Promise<readonly SkillFileEntry[]> =>
    Promise.resolve(Object.entries(read().files).map(([id, text]) => ({ id, text }))),
  write: (id, text) => {
    const s = read();
    s.files[id] = text;
    write(s);
    return Promise.resolve();
  },
  trash: (id) => {
    const s = read();
    const text = s.files[id];
    if (text === undefined) return Promise.resolve();
    s.files = Object.fromEntries(Object.entries(s.files).filter(([k]) => k !== id));
    s.trash.push({ id, text, at: Date.now() });
    write(s);
    return Promise.resolve();
  },
};

const ORDER = [
  "organize",
  "restyle",
  "find-links",
  "beamer-assist",
  "title",
  "draft-check",
  "draft-check-review",
];
const files = import.meta.glob("./builtin/*.md", { query: "?raw", import: "default", eager: true });
const builtinTexts = ORDER.map((id) => files[`./builtin/${id}.md`]!);

let registry: SkillRegistry | null = null;

/** The app's skill registry, created and loaded on first use. */
export function getSkillRegistry(): SkillRegistry {
  if (!registry) {
    registry = createSkillRegistry(builtinTexts, deviceSkillStore);
    void registry.load();
  }
  return registry;
}
