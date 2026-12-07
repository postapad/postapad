// Skills: the registry the app uses. Built-in skill files ship with the app (`builtin/*.md`); the user's overrides and
// own skills live in the vault as `.postapad/skills/<id>.md` (storage vault files), so they travel with the vault, git
// backup and `postapad mcp`. Where the vault cannot keep vault files (no backend yet, or a backend without them) the
// per-device store (key `postapad:ai-skills`) is used. A reset moves the file to a trash, nothing is deleted outright.
// Device-local files from before are copied into the vault once; the device copy is moved to its trash list only after
// the vault write succeeded.
import { StorageError, type StorageBackend } from "@postapad/core";
import { getBackend, getNotesState, subscribeNotes } from "../../notes/store";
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

const skillName = (id: string): `skills/${string}.md` => `skills/${id}.md`;

function vaultBackend(): StorageBackend | null {
  try {
    const b = getBackend();
    return b.capabilities.vaultFiles ? b : null;
  } catch {
    return null; // notes not open yet
  }
}

/** Copies device-local skill files into the vault; each device copy moves to the device trash list only after its write. */
async function migrateDeviceFiles(b: StorageBackend, inVault: ReadonlySet<string>): Promise<void> {
  for (const [id, text] of Object.entries(read().files)) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) continue;
    try {
      if (!inVault.has(id)) await b.writeVaultFile(skillName(id), text, { expectedRev: null });
      await deviceSkillStore.trash(id);
    } catch {
      // keep the device copy; tried again at the next load
    }
  }
}

/** The vault's skill files, falling back to the device store when the vault cannot keep them. */
export const skillStore: SkillStore = {
  async list() {
    const b = vaultBackend();
    if (!b) return deviceSkillStore.list();
    const files = await b.listVaultFiles("skills");
    const ids = new Set(files.map((f) => f.name.slice("skills/".length, -".md".length)));
    if (Object.keys(read().files).length > 0) {
      await migrateDeviceFiles(b, ids);
      return (await b.listVaultFiles("skills")).map(entry);
    }
    return files.map(entry);
  },
  async write(id, text) {
    const b = vaultBackend();
    if (!b) return deviceSkillStore.write(id, text);
    let expectedRev: string | null = null;
    try {
      expectedRev = (await b.readVaultFile(skillName(id))).rev;
    } catch (e) {
      if (!(e instanceof StorageError && e.code === "not-found")) throw e;
    }
    await b.writeVaultFile(skillName(id), text, { expectedRev });
  },
  async trash(id) {
    const b = vaultBackend();
    if (!b) return deviceSkillStore.trash(id);
    try {
      const rec = await b.readVaultFile(skillName(id));
      await b.trashVaultFile(skillName(id), { expectedRev: rec.rev });
    } catch (e) {
      if (!(e instanceof StorageError && e.code === "not-found")) throw e;
    }
  },
};

const entry = (f: { name: string; text: string }): SkillFileEntry => ({
  id: f.name.slice("skills/".length, -".md".length),
  text: f.text,
});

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
    const reg = createSkillRegistry(builtinTexts, skillStore);
    registry = reg;
    void reg.load();
    // The vault opens after start-up (and can change): read its skill files again when the backend is there.
    let seen: StorageBackend | null = vaultBackend();
    subscribeNotes(() => {
      if (!getNotesState().ready) return;
      const now = vaultBackend();
      if (now !== seen) {
        seen = now;
        void reg.load();
      }
    });
  }
  return registry;
}
