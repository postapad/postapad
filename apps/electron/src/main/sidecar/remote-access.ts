// Remote access: the embedded server of the open vault, which runs inside the storage engine (`$serve`, docs/SIDECAR.md
// section 7.3) and serves the vault to the user's other devices (docs/SERVER.md). Main decides where it listens and
// asks before it listens beyond this computer; the page only names a bind choice and a port. No Electron import:
// dialogs, files and the engine come in through `RemoteAccessDeps`, so the rules are unit-tested.
//
// - Off by default, per vault. Turning it on is remembered for that vault (`remote-access.json` in user data) and the
//   server starts again when the vault opens, with the same bind and port: a restart never widens what was confirmed.
// - The server's data (its key, members, invites, derived state) lives in user data, one folder per vault, never in
//   the vault: a vault may be synced to other places, and the key must not travel with it. Nothing here deletes it.
// - The desktop user is the vault's owner and administers it through main (`admin`), never over the network.
import {
  DEFAULT_REMOTE_PORT,
  REMOTE_ADMIN_METHODS,
  isRemoteAccessConfig,
  type RemoteAccessConfig,
  type RemoteAccessError,
  type RemoteAccessState,
  type RemoteAdminMethod,
  type RemoteAdminReply,
  type RemotePeerCall,
  type RemoteBind,
} from "@postapad/core";
import type { LogFields } from "../log";

/** One address of `os.networkInterfaces()`. */
export interface NetAddress {
  readonly address: string;
  readonly family: string | number;
  readonly internal: boolean;
}
export type NetInterfaces = Readonly<Record<string, readonly NetAddress[] | undefined>>;

/** What is remembered per vault. */
export interface StoredRemote {
  readonly enabled: boolean;
  readonly config: RemoteAccessConfig;
}

export const DEFAULT_REMOTE_CONFIG: RemoteAccessConfig = {
  bind: "loopback",
  port: DEFAULT_REMOTE_PORT,
};
/** Largest admin params main forwards (an invite or a member id needs far less). */
const ADMIN_PARAMS_MAX = 4096;

/** Tailscale's address ranges: 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailscaleAddress(address: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 100 && b >= 64 && b <= 127 && v4.slice(3).every((x) => Number(x) <= 255);
  }
  return /^fd7a:115c:a1e0(?::|$)/i.test(address);
}

/** This computer's Tailscale address (IPv4 first), or null when it has none. */
export function tailscaleAddress(ifaces: NetInterfaces): string | null {
  const all = Object.values(ifaces).flatMap((list) => list ?? []);
  const ts = all.filter((a) => !a.internal && isTailscaleAddress(a.address));
  const v4 = ts.find((a) => a.family === "IPv4" || a.family === 4);
  return (v4 ?? ts[0])?.address ?? null;
}

/** The socket address the engine listens on for a config: loopback, every interface, or the Tailscale address. */
export function bindAddress(
  config: RemoteAccessConfig,
  ifaces: NetInterfaces,
): { ok: true; bind: string } | { ok: false; error: "no-tailscale" } {
  switch (config.bind) {
    case "loopback":
      return { ok: true, bind: `127.0.0.1:${String(config.port)}` };
    case "lan":
      return { ok: true, bind: `0.0.0.0:${String(config.port)}` };
    case "tailscale": {
      const ip = tailscaleAddress(ifaces);
      if (ip === null) return { ok: false, error: "no-tailscale" };
      return {
        ok: true,
        bind: ip.includes(":") ? `[${ip}]:${String(config.port)}` : `${ip}:${String(config.port)}`,
      };
    }
  }
}

/** Listening beyond this computer needs the user's yes in main (an OS dialog), every time it is turned on. */
export function needsConfirmation(bind: RemoteBind): boolean {
  return bind !== "loopback";
}

/** The engine's error code as the page sees it. */
export function remoteError(code: string): RemoteAccessError {
  if (code === "already-exists") return "port-in-use";
  if (code === "unsupported" || code === "unknown-method") return "unsupported";
  return "failed";
}

/** Keeps well-formed per-vault entries of the stored file; anything else is ignored (and kept on disk until rewritten). */
export function readRemoteStore(v: unknown): Record<string, StoredRemote> {
  const out: Record<string, StoredRemote> = {};
  if (v === null || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, e] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[0-9A-Za-z_-]{1,64}$/.test(id) || e === null || typeof e !== "object") continue;
    const { enabled, config } = e as Record<string, unknown>;
    if (typeof enabled !== "boolean" || !isRemoteAccessConfig(config)) continue;
    out[id] = { enabled, config: { bind: config.bind, port: config.port } };
  }
  return out;
}

/** Checks an admin call from the page: a known method and small, plain JSON params. */
export function checkAdminCall(
  v: unknown,
): { method: RemoteAdminMethod; params: Record<string, unknown> } | null {
  if (v === null || typeof v !== "object") return null;
  const { method, params, ...rest } = v as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (!(REMOTE_ADMIN_METHODS as readonly unknown[]).includes(method)) return null;
  if (params === null || typeof params !== "object" || Array.isArray(params)) return null;
  let text: string;
  try {
    text = JSON.stringify(params);
  } catch {
    return null;
  }
  if (text.length > ADMIN_PARAMS_MAX) return null;
  return {
    method: method as RemoteAdminMethod,
    params: JSON.parse(text) as Record<string, unknown>,
  };
}

export interface RemoteAccessDeps {
  /** `$serve` on the running engine; rejects with the error code as message. */
  serve(params: Readonly<Record<string, unknown>>): Promise<unknown>;
  /** The open vault's id in main's vault list, or null. */
  currentVaultId(): Promise<string | null>;
  /** The server data folder of a vault (absolute, in user data). */
  dataDir(vaultId: string): string;
  interfaces(): NetInterfaces;
  /** Asks the user before listening beyond this computer; true for yes. */
  confirm(bind: RemoteBind, port: number): Promise<boolean>;
  load(): Promise<unknown>;
  save(value: Record<string, StoredRemote>): Promise<void>;
  /** The state changed (pushed to the pages). */
  changed(state: RemoteAccessState): void;
  log: {
    info(event: string, fields?: LogFields): void;
    error(event: string, fields?: LogFields): void;
  };
}

interface EngineStatus {
  running: boolean;
  address: string | null;
  fingerprint: string | null;
}

function engineStatus(v: unknown): EngineStatus {
  const o = v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
  return {
    running: o.running === true,
    address: typeof o.address === "string" ? o.address : null,
    fingerprint: typeof o.fingerprint === "string" ? o.fingerprint : null,
  };
}

const codeOf = (e: unknown): string => (e instanceof Error ? e.message : "failed");

export class RemoteAccess {
  private chain: Promise<unknown> = Promise.resolve();
  private lastError: RemoteAccessError | null = null;

  constructor(private readonly deps: RemoteAccessDeps) {}

  /** One operation at a time, in call order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async stored(): Promise<Record<string, StoredRemote>> {
    try {
      return readRemoteStore(await this.deps.load());
    } catch {
      return {};
    }
  }

  private async remember(vaultId: string, entry: StoredRemote): Promise<void> {
    const all = await this.stored();
    all[vaultId] = entry;
    await this.deps.save(all);
  }

  private async build(vaultId: string | null): Promise<RemoteAccessState> {
    const entry = vaultId === null ? undefined : (await this.stored())[vaultId];
    let available = vaultId !== null;
    let status: EngineStatus = { running: false, address: null, fingerprint: null };
    if (vaultId !== null) {
      try {
        status = engineStatus(await this.deps.serve({ op: "status" }));
      } catch (e) {
        if (remoteError(codeOf(e)) === "unsupported") available = false;
      }
    }
    return {
      available,
      enabled: entry?.enabled === true,
      running: status.running,
      config: entry?.config ?? DEFAULT_REMOTE_CONFIG,
      address: status.address,
      fingerprint: status.fingerprint,
      error: vaultId === null ? "no-vault" : available ? this.lastError : "unsupported",
    };
  }

  private async publish(vaultId: string | null): Promise<RemoteAccessState> {
    const s = await this.build(vaultId);
    this.deps.changed(s);
    return s;
  }

  state(): Promise<RemoteAccessState> {
    return this.serial(async () => this.build(await this.deps.currentVaultId()));
  }

  /** Turns remote access on for the open vault (asking first unless it is loopback only). */
  start(config: RemoteAccessConfig): Promise<RemoteAccessState> {
    return this.serial(async () => {
      const vaultId = await this.deps.currentVaultId();
      if (vaultId === null) {
        this.lastError = "no-vault";
        return this.build(null);
      }
      // Nothing to ask about when there is no such address.
      const where = bindAddress(config, this.deps.interfaces());
      if (!where.ok) {
        this.lastError = where.error;
        return this.publish(vaultId);
      }
      if (needsConfirmation(config.bind) && !(await this.deps.confirm(config.bind, config.port))) {
        this.deps.log.info("remote-access-declined", { bind: config.bind });
        this.lastError = "declined";
        return this.publish(vaultId);
      }
      this.lastError = await this.launch(vaultId, config);
      if (this.lastError === null) await this.remember(vaultId, { enabled: true, config });
      return this.publish(vaultId);
    });
  }

  /** Turns it off for the open vault: the engine writes the live edits, then stops listening. */
  stop(): Promise<RemoteAccessState> {
    return this.serial(async () => {
      const vaultId = await this.deps.currentVaultId();
      if (vaultId === null) return this.build(null);
      const entry = (await this.stored())[vaultId];
      await this.remember(vaultId, {
        enabled: false,
        config: entry?.config ?? DEFAULT_REMOTE_CONFIG,
      });
      try {
        await this.deps.serve({ op: "stop" });
        this.lastError = null;
      } catch (e) {
        this.lastError = remoteError(codeOf(e));
      }
      this.deps.log.info("remote-access-stopped", {});
      return this.publish(vaultId);
    });
  }

  /** A vault opened (or the engine started again): start its server when the user had turned it on. */
  vaultOpened(): Promise<void> {
    return this.serial(async () => {
      const vaultId = await this.deps.currentVaultId();
      this.lastError = null;
      if (vaultId === null) return;
      const entry = (await this.stored())[vaultId];
      if (entry?.enabled === true) this.lastError = await this.launch(vaultId, entry.config);
      await this.publish(vaultId);
    });
  }

  admin(method: RemoteAdminMethod, params: Record<string, unknown>): Promise<RemoteAdminReply> {
    return this.serial(async () => {
      try {
        const value = await this.deps.serve({ op: "admin", method, params });
        this.deps.log.info("remote-access-admin", { method });
        return { ok: true as const, value };
      } catch (e) {
        const code = codeOf(e);
        this.deps.log.error("remote-access-admin-failed", { method, code });
        return { ok: false as const, code };
      }
    });
  }

  /**
   * A relayed device's session (docs/SERVER.md, relayed devices): forwarded to the engine as it is, outside the
   * serial queue (a poll waits). The engine refuses while the server is not running; the page already checked the
   * device's key against its pairing record, and the server applies membership and role.
   */
  async peer(call: RemotePeerCall): Promise<RemoteAdminReply> {
    const { op, ...rest } = call;
    try {
      return { ok: true as const, value: await this.deps.serve({ op: `peer-${op}`, ...rest }) };
    } catch (e) {
      return { ok: false as const, code: codeOf(e) };
    }
  }

  private async launch(
    vaultId: string,
    config: RemoteAccessConfig,
  ): Promise<RemoteAccessError | null> {
    const bind = bindAddress(config, this.deps.interfaces());
    if (!bind.ok) return bind.error;
    try {
      await this.deps.serve({ op: "start", bind: bind.bind, dataDir: this.deps.dataDir(vaultId) });
      this.deps.log.info("remote-access-started", { bind: config.bind, port: config.port });
      return null;
    } catch (e) {
      const error = remoteError(codeOf(e));
      this.deps.log.error("remote-access-start-failed", { bind: config.bind, error });
      return error;
    }
  }
}
