// Skills: the registry the app uses. Built-in skill files ship with the app (`builtin/*.md`); the user's overrides and
// own skills live in the vault as `.postapad/skills/<id>.md` (storage vault files), so they travel with the vault, git
// backup and `postapad mcp`. Where the vault cannot keep vault files (no backend yet, or a backend without them) the
// per-device store (key `postapad:ai-skills`) is used. A reset moves the file to a trash, nothing is deleted outright.
// Device-local files from before are copied into the vault once; the device copy is moved to its trash list only after
// the vault write succeeded.
import { StorageError, type StorageBackend } from "@postapad/core";
import { t } from "../../i18n";
import { getBackend, getNotesState, notesStarting, subscribeNotes } from "../../notes/store";
import { getPluginRuntime, subscribePluginRuntime } from "../../plugins/runtime";
import {
  createSkillRegistry,
  type PluginSkillFile,
  newSkillId,
  parseSkillFile,
  serializeSkillFile,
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
const idOf = (name: string): string => name.slice("skills/".length, -".md".length);

function vaultBackend(): StorageBackend | null {
  try {
    const b = getBackend();
    return b.capabilities.vaultFiles ? b : null;
  } catch {
    return null; // notes not open yet
  }
}

/**
 * The backend that keeps skill files, or null when this device keeps them. While the notes store is still opening
 * its vault the answer is not known, so callers wait for it (an edit never lands in the device store by accident).
 */
async function resolveBackend(): Promise<StorageBackend | null | "unavailable"> {
  if (!getNotesState().ready) {
    // A window that never opens the vault (the AI panel window) has no skill files to read or write.
    if (!notesStarting()) return "unavailable";
    await new Promise<void>((resolve) => {
      const off = subscribeNotes(() => {
        if (!getNotesState().ready) return;
        off();
        resolve();
      });
      if (getNotesState().ready) {
        off();
        resolve();
      }
    });
  }
  return vaultBackend();
}

const unavailable = (): Error =>
  new Error("Skill files are not available in this window; use the main window.");

/** Newest listing or write wins: an older listing that finishes late must not restore a stale rev. */
let generation = 0;
const warned = new Set<string>();

/**
 * Windows that never open the vault (the AI panel window) get the main window's skill files over the windows channel
 * (read-only: their `write` and `trash` still fail).
 */
let remoteFiles: readonly SkillFileEntry[] = [];

/** Sets the skill files the main window sent and reads them into the registry. */
export function setRemoteSkillFiles(files: readonly SkillFileEntry[]): Promise<void> {
  remoteFiles = files;
  return getSkillRegistry().load();
}

/** The rev of each skill file as last listed or written: a write passes it, so a change made elsewhere is a conflict. */
const revs = new Map<string, string>();

const conflictError = (): Error =>
  new Error(
    t("ai.skills.conflict", "This skill changed elsewhere. Your edit is still in the editor."),
  );

/**
 * Copies device-local skill files into the vault. A device copy moves to the device trash list only after its text is
 * in the vault: unchanged when the vault has the same text, else under a new id when the id is taken there.
 */
async function migrateDeviceFiles(
  b: StorageBackend,
  inVault: ReadonlyMap<string, string>,
): Promise<void> {
  const taken = new Set([...inVault.keys(), ...Object.keys(read().files)]);
  for (const [id, text] of Object.entries(read().files)) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) continue;
    try {
      const there = inVault.get(id);
      if (there === undefined) {
        await b.writeVaultFile(skillName(id), text, { expectedRev: null });
      } else if (there !== text) {
        const parsed = parseSkillFile(text);
        if (!parsed.ok) {
          // Kept on the device untouched; said once, not on every listing.
          if (!warned.has(id)) {
            warned.add(id);
            console.warn(`Device skill "${id}" is not a valid skill file and was not moved.`);
          }
          continue;
        }
        // A copy made by an earlier, interrupted run (or another window) is reused, never written twice.
        // `newSkillId` cuts long ids, so the stem is what it would pick first for this id.
        const stem = newSkillId(`${id} device`, new Set());
        const copy = new RegExp(`^${stem}(-[0-9]+)?$`);
        const same = [...inVault].find(
          ([other, otherText]) =>
            copy.test(other) && otherText === serializeSkillFile({ ...parsed.skill, id: other }),
        );
        if (!same) {
          const newId = newSkillId(`${id} device`, taken);
          taken.add(newId);
          await b.writeVaultFile(
            skillName(newId),
            serializeSkillFile({ ...parsed.skill, id: newId }),
            { expectedRev: null },
          );
        }
      }
      await deviceSkillStore.trash(id);
    } catch {
      // keep the device copy; tried again at the next load
    }
  }
}

/** The vault's skill files, falling back to the device store when the vault cannot keep them. */
export const skillStore: SkillStore = {
  async list() {
    const mine = ++generation;
    const b = await resolveBackend();
    if (b === "unavailable") return remoteFiles;
    if (!b) return deviceSkillStore.list();
    let files: Awaited<ReturnType<StorageBackend["listVaultFiles"]>>;
    try {
      files = await b.listVaultFiles("skills");
      if (Object.keys(read().files).length > 0) {
        await migrateDeviceFiles(b, new Map(files.map((f) => [idOf(f.name), f.text])));
        files = await b.listVaultFiles("skills");
      }
    } catch (e) {
      // Storage that is closed or cannot open (newer database, blocked upgrade): there are no vault files to read now.
      // Any other error still reaches the caller.
      if (e instanceof StorageError && e.code === "unavailable") return [];
      throw e;
    }
    if (mine === generation) {
      revs.clear();
      for (const f of files) revs.set(idOf(f.name), f.rev);
    }
    return files.map(entry);
  },
  async write(id, text) {
    const b = await resolveBackend();
    if (b === "unavailable") throw unavailable();
    if (!b) return deviceSkillStore.write(id, text);
    try {
      const rec = await b.writeVaultFile(skillName(id), text, {
        expectedRev: revs.get(id) ?? null,
      });
      generation++;
      revs.set(id, rec.rev);
    } catch (e) {
      if (e instanceof StorageError && e.code === "conflict") throw conflictError();
      throw e;
    }
  },
  async trash(id) {
    const b = await resolveBackend();
    if (b === "unavailable") throw unavailable();
    if (!b) return deviceSkillStore.trash(id);
    const rev = revs.get(id);
    if (rev === undefined)
      throw new Error(`Skill "${id}" is not in the vault; reload and try again.`);
    try {
      await b.trashVaultFile(skillName(id), { expectedRev: rev });
      generation++;
      revs.delete(id);
    } catch (e) {
      if (e instanceof StorageError && e.code === "not-found") return;
      if (e instanceof StorageError && e.code === "conflict") throw conflictError();
      throw e;
    }
  },
};

const entry = (f: { name: string; text: string }): SkillFileEntry => ({
  id: idOf(f.name),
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
  "kanban",
  "find-dates",
  "review-to-tasks",
];
const files = import.meta.glob("./builtin/*.md", { query: "?raw", import: "default", eager: true });
const builtinTexts = ORDER.map((id) => files[`./builtin/${id}.md`]!);

let registry: SkillRegistry | null = null;

/** The skills the running plugins contribute (none in safe mode or in a window that runs no plugins). */
export function pluginSkillFiles(): PluginSkillFile[] {
  return (getPluginRuntime()?.loader.listSkills() ?? []).map((s) => ({
    pluginId: s.pluginId,
    pluginName: s.pluginName,
    localId: s.id,
    title: s.title,
    text: s.text,
  }));
}

/** Keeps the registry's plugin skills in line with the plugin loader: disabling or removing a plugin drops its skills. */
function followPlugins(reg: SkillRegistry): void {
  let off: (() => void) | null = null;
  const push = (): void => reg.setPluginSkills(pluginSkillFiles());
  const attach = (): void => {
    off?.();
    off = getPluginRuntime()?.loader.subscribe(push) ?? null;
    push();
  };
  subscribePluginRuntime(attach);
  attach();
}

/** The app's skill registry, created and loaded on first use. */
export function getSkillRegistry(): SkillRegistry {
  if (!registry) {
    const reg = createSkillRegistry(builtinTexts, skillStore);
    registry = reg;
    void reg.load();
    followPlugins(reg);
    // The vault opens after start-up (and can change): read its skill files again when the backend is there.
    let seen: StorageBackend | null = vaultBackend();
    let unwatch: (() => void) | null = null;
    const follow = (b: StorageBackend | null): void => {
      unwatch?.();
      unwatch = b
        ? b.watch((ev) => {
            // Any change under skills/ (a pull, another window, an editor, our own write) is read again.
            const skills = ev.kind === "vault-file" && ev.name.startsWith("skills/");
            if (skills || ev.kind === "reset") void reg.load();
          })
        : null;
    };
    follow(seen);
    subscribeNotes(() => {
      if (!getNotesState().ready) return;
      const now = vaultBackend();
      if (now !== seen) {
        seen = now;
        follow(now);
        void reg.load();
      }
    });
  }
  return registry;
}

/** A skill file that was moved to the vault's trash (removed here, or deleted on another device and applied by a sync). */
export interface RemovedSkill {
  readonly id: string;
  readonly text: string;
  /** Title from the file, or the id when the file cannot be read as a skill. */
  readonly title: string;
  /** When it was moved to the trash. */
  readonly at: number;
}

/**
 * The removed skill files, newest first. A file whose text is the same as a live skill's (already restored) and older
 * copies with the same id and text are left out. Windows without vault files list nothing.
 */
export async function listRemovedSkills(): Promise<RemovedSkill[]> {
  const b = await resolveBackend();
  if (b === "unavailable" || !b) return [];
  let live: string[];
  let gone: Awaited<ReturnType<StorageBackend["listVaultFiles"]>>;
  try {
    live = (await b.listVaultFiles("skills")).map((f) => f.text);
    gone = await b.listVaultFiles("skills-removed");
  } catch (e) {
    // A storage or an older desktop engine that does not know the folder has nothing to list.
    if (e instanceof StorageError) return [];
    throw e;
  }
  const seen = new Set<string>();
  const out: RemovedSkill[] = [];
  for (const f of gone) {
    const key = `${f.name}\n${f.text}`;
    if (seen.has(key) || live.includes(f.text) || f.readOnly !== null) continue;
    seen.add(key);
    const id = idOf(f.name);
    const parsed = parseSkillFile(f.text);
    out.push({ id, text: f.text, title: parsed.ok ? parsed.skill.name : id, at: f.modifiedAt });
  }
  return out;
}

/**
 * Writes a removed skill back as `skills/<id>.md` (a create: it never replaces a file). When the id is in use now, or
 * was taken meanwhile, the skill comes back under a new id and both are kept. Returns the id it was restored as.
 */
export async function restoreRemovedSkill(r: RemovedSkill): Promise<string> {
  const b = await resolveBackend();
  if (b === "unavailable" || !b) throw unavailable();
  const taken = new Set((await b.listVaultFiles("skills")).map((f) => idOf(f.name)));
  const created = async (id: string): Promise<boolean> => {
    const parsed = id === r.id ? null : parseSkillFile(r.text);
    if (parsed && !parsed.ok) {
      throw new Error(
        t(
          "ai.skills.restoreInvalid",
          "This removed file is not a valid skill and cannot be restored.",
        ),
      );
    }
    const text = parsed?.ok ? serializeSkillFile({ ...parsed.skill, id }) : r.text;
    try {
      await b.writeVaultFile(skillName(id), text, { expectedRev: null });
      return true;
    } catch (e) {
      if (e instanceof StorageError && e.code === "conflict") return false;
      throw e;
    }
  };
  if (!taken.has(r.id) && (await created(r.id))) {
    generation++;
    return r.id;
  }
  taken.add(r.id);
  for (;;) {
    const id = newSkillId(`${r.id} restored`, taken);
    if (await created(id)) {
      generation++;
      return id;
    }
    taken.add(id);
  }
}
