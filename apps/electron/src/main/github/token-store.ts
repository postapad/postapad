// GitHub tokens of the desktop app, per vault (userData `git-auth.json`). The token is encrypted with Electron
// `safeStorage` (DPAPI / Keychain / libsecret) before it touches the disk; without encryption, or when the user chose
// not to remember it, it stays in this process's memory only. The renderer never receives a token: this module is
// main-only and nothing here logs.
import type { RepoTarget, StoredToken, TokenVault } from "@postapad/git-sync";
import { isBranchName, isRepoName, isRepoOwner } from "@postapad/git-sync";

/** The part of Electron's `safeStorage` used here (injected for tests). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface FileEntry {
  provider: "pat";
  owner: string;
  name: string;
  branch: string;
  /** base64 of the safeStorage ciphertext. */
  token: string;
  expiresAt: number | null;
}

interface FileShape {
  version: 1;
  vaults: Record<string, FileEntry>;
}

export interface GitTokenStoreDeps {
  readonly safe: SafeStorageLike;
  readonly read: () => unknown;
  readonly write: (value: FileShape) => void;
}

export interface GitTokenStore {
  /** A `TokenVault` for one vault id (what the PAT provider of that vault keeps its token in). */
  vaultFor(vaultId: string): TokenVault;
  /** Forgets the token of a vault (memory and disk). */
  forget(vaultId: string): void;
}

const VAULT_ID = /^[A-Za-z0-9_-]{1,64}$/;

function sanitize(raw: unknown): FileShape {
  const out: FileShape = { version: 1, vaults: {} };
  if (typeof raw !== "object" || raw === null) return out;
  const vaults = (raw as { vaults?: unknown }).vaults;
  if (typeof vaults !== "object" || vaults === null) return out;
  for (const [id, e] of Object.entries(vaults as Record<string, unknown>)) {
    if (!VAULT_ID.test(id) || typeof e !== "object" || e === null) continue;
    const o = e as Record<string, unknown>;
    if (
      o.provider !== "pat" ||
      !isRepoOwner(o.owner) ||
      !isRepoName(o.name) ||
      !isBranchName(o.branch) ||
      typeof o.token !== "string" ||
      !(o.expiresAt === null || (typeof o.expiresAt === "number" && Number.isFinite(o.expiresAt)))
    )
      continue;
    out.vaults[id] = {
      provider: "pat",
      owner: o.owner,
      name: o.name,
      branch: o.branch,
      token: o.token,
      expiresAt: o.expiresAt,
    };
  }
  return out;
}

export function createGitTokenStore(deps: GitTokenStoreDeps): GitTokenStore {
  /** Session-only tokens (not remembered, or no safe storage), by vault id. */
  const memory = new Map<string, StoredToken>();
  /** Decrypted remembered tokens, so the keychain is asked once per session. */
  const cache = new Map<string, StoredToken>();

  const readFile = (): FileShape => sanitize(deps.read());
  const dropFromFile = (vaultId: string): void => {
    const file = readFile();
    if (!(vaultId in file.vaults)) return;
    delete file.vaults[vaultId];
    deps.write(file);
  };

  const load = (vaultId: string): StoredToken | null => {
    const held = memory.get(vaultId) ?? cache.get(vaultId);
    if (held) return held;
    const e = readFile().vaults[vaultId];
    if (!e || !deps.safe.isEncryptionAvailable()) return null;
    let token: string;
    try {
      token = deps.safe.decryptString(Buffer.from(e.token, "base64"));
    } catch {
      return null; // another OS user or a reset keychain: the user connects again
    }
    const target: RepoTarget = { owner: e.owner, name: e.name, branch: e.branch };
    const stored: StoredToken = { token, target, expiresAt: e.expiresAt };
    cache.set(vaultId, stored);
    return stored;
  };

  const forget = (vaultId: string): void => {
    memory.delete(vaultId);
    cache.delete(vaultId);
    dropFromFile(vaultId);
  };

  return {
    forget,
    vaultFor(vaultId) {
      if (!VAULT_ID.test(vaultId)) throw new Error("invalid vault id");
      return {
        load: () => Promise.resolve(load(vaultId)),
        save(stored, remember) {
          forget(vaultId);
          if (!remember || !deps.safe.isEncryptionAvailable()) {
            memory.set(vaultId, stored);
            return Promise.resolve({ sessionOnly: true });
          }
          const file = readFile();
          file.vaults[vaultId] = {
            provider: "pat",
            owner: stored.target.owner,
            name: stored.target.name,
            branch: stored.target.branch,
            token: deps.safe.encryptString(stored.token).toString("base64"),
            expiresAt: stored.expiresAt,
          };
          deps.write(file);
          cache.set(vaultId, stored);
          return Promise.resolve({ sessionOnly: false });
        },
        sessionOnly: () => memory.has(vaultId),
        clear() {
          forget(vaultId);
          return Promise.resolve();
        },
      };
    },
  };
}
