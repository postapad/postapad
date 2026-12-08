// The "Connect to vault" dialog as a small state machine with no DOM: address -> (reload) -> check the server and join
// with an invite -> done. The dialog (ConnectVault.tsx) renders `state` and calls the methods; everything it does to the
// outside world comes in through `ConnectDeps`, so the steps are testable without a browser or a server.
import type { AddServerResult, RemoteVaultRecord } from "../storage/remote-vaults";

export type ConnectStep = "address" | "reload" | "verify" | "done";

/** Why the last step failed, in terms the dialog turns into plain words. */
export type ConnectErrorId =
  | "bad-address"
  | "too-many-servers"
  | "not-saved"
  | "unreachable"
  | "wrong-server"
  | "incompatible"
  | "invite-rejected"
  | "already-member"
  | "invalid-input"
  | "rate-limited"
  | "outcome-unknown"
  | "need-code"
  | "need-name"
  | "need-confirm"
  | "not-member"
  | "no-home"
  | "other";

export interface ConnectState {
  readonly step: ConnectStep;
  /** What the user typed for the server address. */
  readonly address: string;
  /** The canonical address once it was added. */
  readonly url: string | null;
  /** The fingerprint this page computed from the server's key (shown to compare). */
  readonly fingerprint: string | null;
  /** The server key (hex) behind that fingerprint; the join pins exactly this key. */
  readonly serverKey: string | null;
  /** The fingerprint the user typed from the invite (optional; when given it is checked automatically). */
  readonly expected: string;
  /** The user says they compared the shown fingerprint with the one they were given. */
  readonly confirmed: boolean;
  readonly code: string;
  readonly name: string;
  readonly busy: boolean;
  readonly error: ConnectErrorId | null;
  /** The vaults this device joined (step `done`). */
  readonly joined: readonly RemoteVaultRecord[];
}

export interface ConnectDeps {
  addServer(raw: string): { result: AddServerResult; url: string | null };
  serverNeedsReload(url: string): boolean;
  probeServer(
    url: string,
    expectedFingerprint?: string,
  ): Promise<{ url: string; fingerprint: string; serverKey: string }>;
  joinServerVault(o: {
    url: string;
    code: string;
    expectedFingerprint?: string;
    /** The key the user was shown; pinned as is, the server is not asked again. */
    verifiedKey?: string;
    name: string;
  }): Promise<RemoteVaultRecord[]>;
  /** Saves everything and reloads the page (the connect lock admits a new address only after a reload). */
  reload(): Promise<void>;
  /** The draft that survives that reload (the canonical address), or null. */
  readDraft(): string | null;
  writeDraft(url: string | null): void;
  /** A name to start with in the name field (this device). */
  defaultName(): string;
}

export function initialConnectState(deps: Pick<ConnectDeps, "defaultName">): ConnectState {
  return {
    step: "address",
    address: "",
    url: null,
    fingerprint: null,
    serverKey: null,
    expected: "",
    confirmed: false,
    code: "",
    name: deps.defaultName(),
    busy: false,
    error: null,
    joined: [],
  };
}

/** Maps what the server code or the remote backend threw to a message id. */
export function connectErrorId(e: unknown): ConnectErrorId {
  // By name, so this module (and the dialog) does not pull the whole remote backend into the first load.
  const err = e as { name?: unknown; code?: unknown } | null;
  if (err?.name !== "RemoteServerError") return "other";
  switch (err.code) {
    case "unreachable":
    case "closed":
    case "bad-opening":
      return "unreachable";
    case "unknown-device":
      return "not-member";
    case "wrong-server":
      return "wrong-server";
    case "incompatible":
      return "incompatible";
    case "invite-rejected":
      return "invite-rejected";
    case "already-member":
      return "already-member";
    case "invalid-input":
      return "invalid-input";
    case "rate-limited":
      return "rate-limited";
    case "outcome-unknown":
      return "outcome-unknown";
    default:
      return "other";
  }
}

export class ConnectFlow {
  private s: ConnectState;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: ConnectDeps) {
    this.s = initialConnectState(deps);
  }

  get state(): ConnectState {
    return this.s;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<ConnectState>): void {
    this.s = { ...this.s, ...patch };
    this.listeners.forEach((fn) => {
      fn();
    });
  }

  setAddress(address: string): void {
    this.set({ address, error: null });
  }
  setCode(code: string): void {
    this.set({ code, error: null });
  }
  setName(name: string): void {
    this.set({ name, error: null });
  }
  setExpected(expected: string): void {
    this.set({ expected, error: null });
  }
  setConfirmed(confirmed: boolean): void {
    this.set({ confirmed, error: null });
  }

  /** Back to the first step (a different address). The added server stays in the list. */
  restart(): void {
    this.deps.writeDraft(null);
    this.s = { ...initialConnectState(this.deps), name: this.s.name };
    this.listeners.forEach((fn) => {
      fn();
    });
  }

  /** The page was reloaded in the middle of connecting: go on with the address it saved. */
  async resume(): Promise<void> {
    const url = this.deps.readDraft();
    if (url === null || this.s.step !== "address") return;
    this.deps.writeDraft(null);
    this.set({ address: url });
    await this.submitAddress();
  }

  /** Step 1: remember the address, reload if the page may not contact it yet, then ask the server who it is. */
  async submitAddress(): Promise<void> {
    if (this.s.busy) return;
    const added = this.deps.addServer(this.s.address);
    if (added.result === "invalid" || added.url === null) {
      this.set({ error: "bad-address" });
      return;
    }
    if (added.result === "full") {
      this.set({ error: "too-many-servers" });
      return;
    }
    if (added.result === "unsaved") {
      this.set({ error: "not-saved" });
      return;
    }
    const url = added.url;
    if (this.deps.serverNeedsReload(url)) {
      this.deps.writeDraft(url);
      this.set({ step: "reload", url, error: null });
      return;
    }
    await this.check(url);
  }

  /** The "Reload" button of step `reload`. */
  async reload(): Promise<void> {
    this.set({ busy: true });
    try {
      await this.deps.reload();
    } finally {
      this.set({ busy: false });
    }
  }

  private async check(url: string): Promise<void> {
    this.set({ busy: true, error: null, url });
    try {
      const probed = await this.deps.probeServer(url);
      this.set({
        step: "verify",
        url: probed.url,
        fingerprint: probed.fingerprint,
        serverKey: probed.serverKey,
        busy: false,
      });
    } catch (e) {
      this.set({ step: "address", busy: false, error: connectErrorId(e) });
    }
  }

  /** Step 2: compare the fingerprint, redeem the invite code, remember the vaults. */
  async submitJoin(): Promise<void> {
    const { url, code, name, expected, confirmed, busy, serverKey, fingerprint } = this.s;
    if (busy || url === null || serverKey === null || fingerprint === null) return;
    if (code.trim() === "") {
      this.set({ error: "need-code" });
      return;
    }
    if (name.trim() === "") {
      this.set({ error: "need-name" });
      return;
    }
    // Either the fingerprint from the invite was typed (and is checked here), or the user says they compared it.
    if (expected.trim() === "" && !confirmed) {
      this.set({ error: "need-confirm" });
      return;
    }
    this.set({ busy: true, error: null });
    try {
      const joined = await this.deps.joinServerVault({
        url,
        code: code.trim(),
        // The typed fingerprint wins; otherwise the one that was shown (and confirmed) is what must match.
        expectedFingerprint: expected.trim() !== "" ? expected.trim() : fingerprint,
        verifiedKey: serverKey,
        name: name.trim(),
      });
      // The code is used once and not kept anywhere.
      this.set({ step: "done", busy: false, joined, code: "" });
    } catch (e) {
      this.set({ busy: false, error: connectErrorId(e) });
    }
  }
}
