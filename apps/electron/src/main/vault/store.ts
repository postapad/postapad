// The recent-vaults list (`vaults.json` in userData). Paths live here and in main only; the renderer sees ids.
import { randomBytes } from "node:crypto";
import { readJson, writeJsonAtomic } from "../window-state";

export interface VaultEntry {
  id: string;
  path: string;
  name: string;
  lastOpenedAt: number;
  /** The id in the vault's `.postapad/vault.json` when it was last opened (tells a moved vault or a copy). */
  vaultId?: string;
}

const MAX_ENTRIES = 20;

export function newVaultId(): string {
  return randomBytes(12).toString("base64url");
}

export function sanitizeEntries(raw: unknown): VaultEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: VaultEntry[] = [];
  const ids = new Set<string>();
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const o = e as Record<string, unknown>;
    if (
      typeof o.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(o.id) ||
      ids.has(o.id) ||
      typeof o.path !== "string" ||
      o.path === "" ||
      typeof o.name !== "string" ||
      typeof o.lastOpenedAt !== "number" ||
      !Number.isFinite(o.lastOpenedAt)
    ) {
      continue;
    }
    ids.add(o.id);
    const entry: VaultEntry = {
      id: o.id,
      path: o.path,
      name: o.name.slice(0, 255),
      lastOpenedAt: o.lastOpenedAt,
    };
    if (typeof o.vaultId === "string" && /^[0-9A-Z]{26}$/.test(o.vaultId))
      entry.vaultId = o.vaultId;
    out.push(entry);
  }
  return out.slice(0, MAX_ENTRIES);
}

const samePath = (a: string, b: string, caseInsensitive: boolean): boolean =>
  caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Adds the vault or moves it to the front with a new time; keeps the id of a known path. */
export function touchEntry(
  list: readonly VaultEntry[],
  path: string,
  name: string,
  now: number,
  makeId: () => string,
  caseInsensitive: boolean,
  vaultId: string | null = null,
): { list: VaultEntry[]; entry: VaultEntry } {
  const known = list.find((e) => samePath(e.path, path, caseInsensitive));
  const entry: VaultEntry = {
    id: known?.id ?? makeId(),
    path,
    name,
    lastOpenedAt: now,
  };
  if (vaultId !== null) entry.vaultId = vaultId;
  const rest = list.filter((e) => e !== known);
  return { list: [entry, ...rest].slice(0, MAX_ENTRIES), entry };
}

export function forgetEntry(list: readonly VaultEntry[], id: string): VaultEntry[] {
  return list.filter((e) => e.id !== id);
}

export class VaultStore {
  private entries: VaultEntry[];

  constructor(private readonly file: string) {
    this.entries = sanitizeEntries(readJson(file));
  }

  all(): readonly VaultEntry[] {
    return this.entries;
  }

  get(id: string): VaultEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  set(list: VaultEntry[]): void {
    this.entries = list;
    try {
      writeJsonAtomic(this.file, list);
    } catch {
      /* best effort: the list is a convenience */
    }
  }
}
