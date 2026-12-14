// Types of `window.postapadDesktop` plus the fixed channel names (no DOM, Node or Electron imports). The shell
// (preload and main) and the web app's platform bridge share this one definition.
import type { Unsubscribe } from "../storage/types";
import type { AiErrorKind } from "../ai/errors";

export const DESKTOP_GLOBAL = "postapadDesktop";
/** Increases whenever this interface gains or changes a member. The web app feature-detects by it. */
// Optional members older shells lack (the web app feature-detects them): ai.agy.check and ai.agy.confirm.
// From 8 the shell also opens pane windows (`?view=pane`) and admits one more AI origin, reserved for the opt-in web
// search server; the web app checks `shellApi >= PANE_WINDOWS_SHELL_API` / `WEB_SEARCH_ORIGIN_SHELL_API` for them.
// From 9 the shell also lets the app's page open relay WebSocket connections (wss:, loopback ws:) and use the camera
// (video only); the web app checks `shellApi >= RELAY_SHELL_API` / `CAMERA_SHELL_API` and hides sharing and QR
// scanning on an older shell.
// From 10 the shell has the `remoteAccess` group (the embedded server, off by default); the web app checks
// `shellApi >= REMOTE_ACCESS_SHELL_API` and the group's presence, and hides the Remote access page without them.
// From 11 the shell has the plugin net frame: its CSP header for `/plugin-net.html`, a request filter that admits plugin
// traffic from that child frame only, and `plugins.requestNet` / `narrowNet`; the web app checks the members' presence.
export const SHELL_API = 11;
/** First SHELL_API whose shell serves and filters the plugin net frame (`plugins.requestNet`, `narrowNet`). */
export const NET_FRAME_SHELL_API = 11;
/** First SHELL_API whose shell has the `remoteAccess` group (the desktop's embedded server). */
export const REMOTE_ACCESS_SHELL_API = 10;
/** First SHELL_API whose shell lets the page connect to a sharing relay (CSP header and network filter admit wss:). */
export const RELAY_SHELL_API = 9;
/** First SHELL_API whose save dialog knows the `age` kind (encrypted share bundles, `.zip.age`). */
export const AGE_SAVE_SHELL_API = 9;
/** First SHELL_API whose shell grants the page the camera (video only) for scanning a pairing QR code. */
export const CAMERA_SHELL_API = 9;
/** First SHELL_API whose shell opens pane windows (`?view=pane`, the group view in its own window). */
export const PANE_WINDOWS_SHELL_API = 8;
/** First SHELL_API whose shell admits the web search server's origin on top of one origin per AI provider. */
export const WEB_SEARCH_ORIGIN_SHELL_API = 8;
/**
 * Lowest SHELL_API the web build needs; written to release.json `minShell`. A shell below it gets the plain web
 * bridge. Bump only when web code stops feature-detecting a member (a downloaded web layer may run on an older
 * shell, so raising SHELL_API alone must never lock one out).
 */
export const MIN_SHELL = 4;
// Plugin support (the optional `plugins` group: the main window's network grants for plugins, and plugin packages
// downloaded from a URL) is detected by the group's presence, not by a SHELL_API number, so it combines with any other
// shell change that raises SHELL_API.

export type DesktopOs = "windows" | "macos" | "linux";

/** The constants the preload reads once, synchronously, before the page's first script (`null` when refused). */
export interface DesktopBoot {
  readonly shellApi: number;
  readonly os: DesktopOs;
}

export interface DesktopInfo {
  readonly shell: string;
  readonly web: string;
  readonly sidecar: string | null;
  readonly sidecarApi: number | null;
  readonly electron: string;
  readonly os: DesktopOs;
  readonly arch: string;
}

/** How far the open of a vault has come. */
export interface OpeningProgress {
  readonly done: number;
  readonly total: number;
}

/** A vault as the renderer sees it: never a path. */
export interface VaultRef {
  readonly id: string;
  readonly name: string;
  readonly available: boolean;
}

export interface BackendSession<Hello = unknown> {
  readonly conn: number;
  readonly epoch: number;
  readonly hello: Hello;
}

export interface BackendRequest {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
}

export type OpenedFile =
  | { readonly kind: "note"; readonly noteId: string }
  | { readonly kind: "external"; readonly name: string; readonly text: string }
  | {
      readonly kind: "unreadable";
      readonly name: string;
      readonly reason: "too-large" | "not-utf8" | "io";
    };

export type UpdateState =
  | { readonly state: "idle" | "disabled" | "checking" | "none" }
  | {
      readonly state: "available";
      readonly version: string;
      /** Release notes as plain text (never rendered as HTML). */
      readonly notes: string;
      /** The Release page with the installer. */
      readonly notesUrl: string;
    }
  | { readonly state: "downloading"; readonly percent: number }
  | { readonly state: "ready"; readonly version: string }
  | {
      readonly state: "error";
      readonly message: string;
      readonly releasesUrl: string;
      /** `message` "rate-limited" only: when GitHub lifts the limit (ms since the epoch), if it said. */
      readonly resetAt?: number;
    };

export type SaveKind = "zip" | "md" | "pdf" | "json" | "tex" | "age";
/** Why a web-layer check or download failed. */
export type WebLayerError =
  | "offline"
  | "timeout"
  | "http"
  | "too-large"
  | "bad-signature"
  | "bad-manifest"
  | "hash-mismatch"
  | "disk"
  | "feed-refused";

/** The web layer this shell serves now. */
export interface WebLayerRunning {
  /** Release id `<version>+<commit[0..12]>` of a downloaded layer; `null` = the layer built into the installer. */
  readonly id: string | null;
  readonly version: string;
  readonly source: "embedded" | "downloaded";
}

/** A release note of a version after the running one (plain text, never rendered as HTML). */
export interface WebLayerNote {
  readonly version: string;
  readonly en: string;
  readonly ko: string;
}

/** Signed web-layer updates (the app content), as main reports them. */
export type WebLayerState = {
  readonly running: WebLayerRunning;
  /** Set once after a downloaded layer failed its first start and the shell went back to `to`. */
  readonly rolledBack?: { readonly from: string; readonly to: string };
} & (
  | { readonly state: "idle" | "disabled" | "checking" | "none" }
  | {
      readonly state: "available";
      readonly version: string;
      readonly built: string;
      readonly commit: string;
      /** Only versions after the running one. */
      readonly notes: readonly WebLayerNote[];
      readonly downloadBytes: number;
      readonly downloadFiles: number;
      readonly totalBytes: number;
    }
  | { readonly state: "needs-shell"; readonly version: string; readonly minShell: number }
  | {
      readonly state: "downloading";
      readonly version: string;
      readonly doneBytes: number;
      readonly totalBytes: number;
    }
  | { readonly state: "ready"; readonly version: string }
  | { readonly state: "applying"; readonly version: string; readonly waiting: number }
  | { readonly state: "error"; readonly code: WebLayerError }
);

/** The `webLayer` group of the desktop API (shells from SHELL_API 4; the web app feature-detects it). */
export interface DesktopWebLayer {
  state(): Promise<WebLayerState>;
  /** Downloads the missing files of the offered layer (verified); progress arrives on `onState`. */
  download(): Promise<void>;
  cancel(): Promise<void>;
  /** Asks every app window to flush (`onPrepare`), then switches to the downloaded layer and reloads them. */
  apply(): Promise<void>;
  /** Switches and reloads without waiting for windows that have not answered `prepare`. */
  applyAnyway(): Promise<void>;
  /** This window flushed its pending saves for the `prepare` with this token. */
  prepared(token: string): void;
  /** The app shell of the running layer rendered (`id` of `running`). */
  booted(id: string | null): void;
  /** The running layer could not start (start-failure screen). */
  bootFailed(id: string | null): void;
  onState(cb: (state: WebLayerState) => void): Unsubscribe;
  /** Main asks the page to flush before a layer switch; answer with `prepared(token)`. */
  onPrepare(cb: (token: string) => void): Unsubscribe;
}

/**
 * A notice from main (an error, the storage engine stopping) that the page shows as an in-app modal: plain text
 * only, never rendered as HTML, and no paths. A question whose answer grants something (opening a folder as the
 * vault) is never sent to the page; main asks it with an OS dialog.
 */
export interface ShellQuestion {
  readonly id: number;
  readonly type: "info" | "question" | "warning" | "error";
  readonly message: string;
  /** Paragraphs apart by a blank line; single line breaks are kept. */
  readonly detail: string;
  /** Button labels; the answer is the index of the one pressed. */
  readonly buttons: readonly string[];
  /** The button Enter presses (it has the focus when the dialog opens). */
  readonly defaultId: number;
  /** The answer when the dialog is closed with Escape. */
  readonly cancelId: number;
}

/**
 * The `dialogs` group (shells from SHELL_API 5; the web app feature-detects it). Main shows its messages in the
 * page once the page listens; before that, and in windows without the app, it falls back to the OS dialog.
 */
export interface DesktopDialogs {
  /** Subscribing tells main this page can show its messages. */
  onAsk(cb: (question: ShellQuestion) => void): Unsubscribe;
  /** The user pressed button `index` of question `id`. */
  answer(id: number, index: number): void;
}

/** What `saveFile` sends: a bare file name (never a path), the bytes and the kind that picks the dialog filter. */
export interface SaveFileRequest {
  readonly suggestedName: string;
  readonly bytes: Uint8Array;
  readonly kind: SaveKind;
}

export type SaveFileResult = "saved" | "cancelled";

/** One AI request for the main-process proxy. `id` is chosen by the page, unique among its in-flight requests. */
export interface AiProxyRequest {
  readonly id: number;
  readonly providerId: string;
  readonly method: "GET" | "POST";
  readonly url: string;
  /** May carry `AI_KEY_PLACEHOLDER`; main swaps in the stored key, only for URLs inside the provider's base URL. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

/** What the proxy pushes back for a request id: one `head`, any number of `chunk`s, then `end`; or `error`. */
export type AiProxyEvent =
  | {
      readonly id: number;
      readonly t: "head";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
    }
  | { readonly id: number; readonly t: "chunk"; readonly text: string }
  | { readonly id: number; readonly t: "end" }
  | {
      readonly id: number;
      readonly t: "error";
      readonly kind: AiErrorKind;
      /** Already stripped of keys. */
      readonly message: string;
    };

/** The Antigravity CLI as main knows it: only whether it can run and the file name (never the folder). */
export interface AgyStatus {
  /** False when the shell switches the CLI provider off: it is then neither offered nor run. */
  readonly enabled: boolean;
  readonly available: boolean;
  readonly name: string | null;
  /** The installed program's version ("x.y.z"), or null when unknown. */
  readonly version: string | null;
  /** The version the app's text-only limits were last checked on. */
  readonly checkedVersion: string;
  /** Runs are allowed: the version is the checked one, or the user confirmed this exact version in main. */
  readonly confirmed: boolean;
}

/** What main pushes for one CLI run: text chunks, then `end`; or `error`. */
export type AgyEvent =
  | { readonly id: number; readonly t: "chunk"; readonly text: string }
  | { readonly id: number; readonly t: "end" }
  | {
      readonly id: number;
      readonly t: "error";
      readonly kind: AiErrorKind;
      readonly message: string;
    };
/** The repository a vault's git backup is connected to. */
export interface DesktopGitTarget {
  readonly owner: string;
  readonly name: string;
  readonly branch: string;
}

/** GitHub connection of the current vault as the renderer sees it: never the token. */
export interface DesktopGitStatus {
  readonly target: DesktopGitTarget | null;
  readonly state: "signed-out" | "signed-in" | "expired";
  readonly login: string | null;
  readonly expiresAt: number | null;
  /** The token is kept in main's memory for this session only. */
  readonly sessionOnly: boolean;
  /** OS encryption is available, so "remember on this device" survives a restart. */
  readonly canRemember: boolean;
}

/** `github.connect`: a pasted fine-grained token for one repository. */
export interface DesktopGitConnectRequest {
  readonly owner: string;
  readonly name: string;
  /** `null` = the repository's default branch. */
  readonly branch: string | null;
  readonly token: string;
  readonly remember: boolean;
}

/** Same shape as git-sync's `RepoInfo` (core does not depend on git-sync). */
export interface DesktopRepoInfo {
  readonly owner: string;
  readonly name: string;
  readonly visibility: "public" | "private" | "internal";
  readonly defaultBranch: string;
  readonly canPush: boolean;
}

/** Same shape as git-sync's `GitSyncErrorInfo`; messages never contain a token. */
export interface DesktopGitError {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

/** GitHub calls answer with a value or a typed error (IPC would flatten a thrown error to a string). */
export type DesktopGitReply<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DesktopGitError };

/**
 * The operations of `github.syncState`: the sync state, base index and blob id cache of the current vault, which main
 * keeps in one JSON file in the user data folder (one file per vault). Arguments and results are plain JSON.
 */
export type DesktopSyncStateOp =
  "load" | "save" | "loadBaseIndex" | "saveBaseIndex" | "getBlobIds" | "putBlobIds" | "clear";

/** Why `plugins.downloadFromUrl` returned no package. */
export type DesktopPluginDownloadError =
  /** The user said no in main's question, or the window closed meanwhile. */
  | "cancelled"
  /** Not an https URL main may fetch (no user name or password, at most 2048 characters). */
  | "invalid-url"
  /** Larger than the package size cap. */
  | "too-large"
  /** The server answered with something other than 200 (also: too many or insecure redirects). */
  | "http"
  | "network"
  | "timeout"
  /** This window has a download running already. */
  | "busy";

/** A plugin package main downloaded: the raw bytes (the page verifies them as it does a picked file) and a file name. */
export type DesktopPluginDownload =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly name: string }
  | { readonly ok: false; readonly error: DesktopPluginDownloadError };

/** What the page asks main to grant while it runs: one origin, for which plugin and why (shown in main's dialog). */
export interface DesktopNetRequest {
  /** The origin as `URL.origin` writes it (https, or http on loopback). */
  readonly origin: string;
  /** The plugin's name, as the page shows it. */
  readonly plugin: string;
  /** The plugin's own words for the slot (may be empty). */
  readonly label: string;
  /** The origin this one replaces in the same slot, or null. */
  readonly replaces: string | null;
  /** `slot`: a user origin slot of the plugin; `enable`: an origin of the manifest of a plugin just enabled or installed. */
  readonly kind: "slot" | "enable";
}

/** Main's answer to `requestNet`: `granted` only after the user said yes in an OS dialog. */
export type DesktopNetAnswer = "granted" | "denied" | "busy";

/**
 * The `plugins` group (optional: older shells lack it, and the web app feature-detects it). Plugin frames never reach
 * it: the preload is attached to the top frame only, and main accepts these calls from the main window's page only.
 */
export interface DesktopPlugins {
  /**
   * Once per page load, at startup: the network origins granted to enabled plugins (the same list the page's connect
   * lock admits). Main's request filter lets this page's own fetches reach exactly these origins until it loads again,
   * and refuses a second declaration. Rejects `not-main-window` in any other window.
   */
  declareNet(origins: readonly string[]): Promise<void>;
  /**
   * Widens the declaration while the page runs (SHELL_API 11, optional: shells below SHELL_API 11 have the group without it, so feature-detect the member). Main shows an OS dialog
   * naming the origin, and only a yes (`granted`) lets the plugin net frame reach it; `busy` while another question of
   * this window is open. Rejects `not-main-window`, and `not-started` when the page has not declared (or reloaded).
   */
  requestNet?(req: DesktopNetRequest): Promise<DesktopNetAnswer>;
  /** Takes origins out of the declaration now (keeps only those of the current list that `origins` names). */
  narrowNet?(origins: readonly string[]): Promise<void>;
  /**
   * Main asks the user (an OS dialog naming the address), then downloads the package over https without cookies,
   * with a size cap and a time limit. The bytes are not trusted: the page checks them like a file the user picked.
   */
  downloadFromUrl(url: string): Promise<DesktopPluginDownload>;
}

/**
 * Where the desktop's embedded server listens. `loopback` (the default) is this computer only (also the target of
 * `tailscale serve`); `lan` is every network interface; `tailscale` is this computer's Tailscale address. Both others
 * need a confirmation in main, and devices reach them only with HTTPS in front.
 */
export type RemoteBind = "loopback" | "lan" | "tailscale";
export const REMOTE_BINDS: readonly RemoteBind[] = ["loopback", "lan", "tailscale"];
/** The port when the user has not chosen one. Configuration, not an address: the host is the bind choice. */
export const DEFAULT_REMOTE_PORT = 8787;
/** Ports the user may choose (no privileged ports). */
export const REMOTE_PORT_MIN = 1024;
export const REMOTE_PORT_MAX = 65535;

export interface RemoteAccessConfig {
  readonly bind: RemoteBind;
  readonly port: number;
}

/** A well-formed config: a known bind and a whole port in range, nothing else. */
export function isRemoteAccessConfig(v: unknown): v is RemoteAccessConfig {
  if (v === null || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    Object.keys(o).every((k) => k === "bind" || k === "port") &&
    (REMOTE_BINDS as readonly unknown[]).includes(o.bind) &&
    Number.isSafeInteger(o.port) &&
    (o.port as number) >= REMOTE_PORT_MIN &&
    (o.port as number) <= REMOTE_PORT_MAX
  );
}

/** Why remote access is not running as asked. */
export type RemoteAccessError =
  /** This build's storage engine has no server. */
  | "unsupported"
  /** No vault is open. */
  | "no-vault"
  /** The port is taken by another program. */
  | "port-in-use"
  /** The `tailscale` bind was chosen but this computer has no Tailscale address. */
  | "no-tailscale"
  /** The user said no to main's question about listening beyond this computer. */
  | "declined"
  | "failed";

/** The embedded server of the open vault, as main reports it. */
export interface RemoteAccessState {
  /** The storage engine can serve (built with the server). */
  readonly available: boolean;
  /** The user turned it on for this vault (main starts it again when the vault opens). */
  readonly enabled: boolean;
  readonly running: boolean;
  /** The last chosen (or default) bind and port. */
  readonly config: RemoteAccessConfig;
  /** Where it listens (`host:port`) while running. */
  readonly address: string | null;
  /** The server key's fingerprint, which devices compare when they join. */
  readonly fingerprint: string | null;
  readonly error: RemoteAccessError | null;
}

/** The owner methods of the embedded vault (docs/SERVER.md section 5.4), run by main for the desktop user. */
export type RemoteAdminMethod =
  | "invites.create"
  | "invites.list"
  | "invites.revoke"
  | "members.list"
  | "members.setRole"
  | "members.remove";
export const REMOTE_ADMIN_METHODS: readonly RemoteAdminMethod[] = [
  "invites.create",
  "invites.list",
  "invites.revoke",
  "members.list",
  "members.setRole",
  "members.remove",
];

/** A result, or the server's error code (`denied`, `not-found`, `unavailable`, `bad-params`, ...). */
export type RemoteAdminReply =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: string };

/** The channels of a relayed device's session with the embedded server. */
export const REMOTE_PEER_CHANNELS = ["rpc", "sync", "awareness", "policy"] as const;
export type RemotePeerChannel = (typeof REMOTE_PEER_CHANNELS)[number];

/**
 * A relayed device's session with the embedded server (the page authenticated the device's Noise key against the
 * pairing record and carries its session messages; the server applies the device's membership and role).
 * `data` is base64 of one session message.
 */
export type RemotePeerCall =
  | { readonly op: "open"; readonly peer: string }
  | {
      readonly op: "send";
      readonly session: number;
      readonly channel: RemotePeerChannel;
      readonly data: string;
    }
  | { readonly op: "poll"; readonly session: number; readonly waitMs?: number }
  | { readonly op: "close"; readonly session: number };

/** The shape main checks a peer call against before the engine sees it; null when it is not one. */
export function checkRemotePeerCall(v: unknown): RemotePeerCall | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  const session = o.session;
  const okSession = typeof session === "number" && Number.isSafeInteger(session) && session > 0;
  switch (o.op) {
    case "open":
      return keys === "op,peer" && typeof o.peer === "string" && /^[0-9a-f]{64}$/.test(o.peer)
        ? { op: "open", peer: o.peer }
        : null;
    case "send":
      return keys === "channel,data,op,session" &&
        okSession &&
        (REMOTE_PEER_CHANNELS as readonly unknown[]).includes(o.channel) &&
        typeof o.data === "string" &&
        o.data.length <= 1_500_000
        ? { op: "send", session, channel: o.channel as RemotePeerChannel, data: o.data }
        : null;
    case "poll": {
      const w = o.waitMs;
      const wOk = w === undefined || (typeof w === "number" && Number.isInteger(w) && w >= 0);
      return (keys === "op,session" || keys === "op,session,waitMs") && okSession && wOk
        ? { op: "poll", session, ...(w === undefined ? {} : { waitMs: Math.min(w, 2000) }) }
        : null;
    }
    case "close":
      return keys === "op,session" && okSession ? { op: "close", session } : null;
    default:
      return null;
  }
}

/**
 * The `remoteAccess` group (shells from SHELL_API 10; the web app feature-detects it). Main window only. The server
 * runs in the storage engine; nothing listens until `start`, and main asks the user (an OS dialog) before it listens
 * beyond this computer.
 */
export interface DesktopRemoteAccess {
  state(): Promise<RemoteAccessState>;
  start(config: RemoteAccessConfig): Promise<RemoteAccessState>;
  /** Stops listening after the live edits are written; the vault keeps its data, members and keys. */
  stop(): Promise<RemoteAccessState>;
  admin(
    method: RemoteAdminMethod,
    params: Readonly<Record<string, unknown>>,
  ): Promise<RemoteAdminReply>;
  /** Relayed devices (optional: only shells that carry them have it). Fails with `unavailable` while off. */
  peer?(call: RemotePeerCall): Promise<RemoteAdminReply>;
  onState(cb: (state: RemoteAccessState) => void): Unsubscribe;
}

export interface PostapadDesktop<Frame = unknown, Hello = unknown> {
  readonly shellApi: number;
  readonly os: DesktopOs;
  info(): Promise<DesktopInfo>;
  readonly vault: {
    current(): Promise<VaultRef | null>;
    recent(): Promise<VaultRef[]>;
    /** Each opening asks the user first (in the shell); null means they declined or the folder cannot be used. */
    choose(): Promise<VaultRef | null>;
    openDefault(): Promise<VaultRef | null>;
    open(vaultId: string): Promise<VaultRef | null>;
    forget(vaultId: string): Promise<void>;
    reveal(noteId?: string): Promise<void>;
    onChanged(cb: (vault: VaultRef | null) => void): Unsubscribe;
    /** While a vault is being opened: `done` of `total` files are accounted for. Only large opens report. */
    onOpening(cb: (progress: OpeningProgress) => void): Unsubscribe;
  };
  readonly backend: {
    open(): Promise<BackendSession<Hello>>;
    request(req: BackendRequest): void;
    /** Asks main to cancel a cancellable request (`verify`, `searchCandidates`, `listForeign`). */
    cancel(id: number): void;
    onFrame(cb: (frame: Frame) => void): Unsubscribe;
    close(): Promise<void>;
  };
  /** The window this page is in. */
  readonly window: {
    /** Keeps this window above all others (or stops doing so); resolves to the state now in effect. */
    setAlwaysOnTop(on: boolean): Promise<boolean>;
    isAlwaysOnTop(): Promise<boolean>;
    /** Brings the window the page is in to the front (another window of the app asked for it). */
    focus(): Promise<void>;
    /** Colours the window's title-bar buttons to match the app bar (`#rrggbb`). A no-op without a title-bar overlay. */
    setTitleBarColor(color: string): Promise<void>;
  };
  /** From shell API 6; absent on older shells (check before use). AI: keys live in main (OS keychain); requests to the provider are made by main. There is no key getter. */
  readonly ai?: {
    readonly keys: {
      has(providerId: string): Promise<boolean>;
      set(providerId: string, key: string): Promise<void>;
      remove(providerId: string): Promise<void>;
    };
    /**
     * Once per page load, before any other AI call: the origins this page may reach through main (the AI providers
     * configured at startup; none while AI is off). Main refuses every other origin until the page loads again, and
     * refuses a second declaration.
     */
    declare(origins: readonly string[]): Promise<void>;
    /**
     * Tells main the provider's base URL (the only place its key may be sent). Rejects an endpoint the rules refuse
     * (`invalid-argument:endpoint`) or one whose origin this page did not declare at load (`not-admitted`).
     */
    configure(providerId: string, baseUrl: string): Promise<void>;
    request(req: AiProxyRequest): void;
    /** Aborts one of this window's own requests; another window's id is ignored. */
    abort(id: number): void;
    onEvent(cb: (event: AiProxyEvent) => void): Unsubscribe;
    /**
     * The Antigravity CLI (`agy -p`). Main picks and stores the executable; the page only names the prompt. There is
     * no path or argument from the page, and no key.
     */
    readonly agy: {
      status(): Promise<AgyStatus>;
      /** Main opens a file picker and remembers the choice if it can be run. */
      choose(): Promise<AgyStatus>;
      /** Reads the installed version (runs `agy --version`); the page calls it only once agy was added. */
      check(): Promise<AgyStatus>;
      /** Main asks the user (an OS dialog) to allow runs with an unchecked version, and remembers a yes for it. */
      confirm(): Promise<AgyStatus>;
      run(req: { readonly id: number; readonly prompt: string }): void;
      abort(id: number): void;
      onEvent(cb: (event: AgyEvent) => void): Unsubscribe;
    };
  };
  openExternal(url: string): Promise<boolean>;
  saveFile(opts: SaveFileRequest): Promise<SaveFileResult>;
  readonly files: {
    onOpen(cb: (files: OpenedFile[]) => void): Unsubscribe;
  };
  /**
   * Installer updates. `check` asks GitHub Releases (only when called: a click, or the opt-in start-up check);
   * `download` opens the Release page in the default browser; `install` is not supported in this version.
   */
  readonly update: {
    check(): Promise<void>;
    download(): Promise<void>;
    install(): Promise<void>;
    onState(cb: (state: UpdateState) => void): Unsubscribe;
  };
  /**
   * From shell API 6; absent on older shells (check before use, the git backup UI is hidden without it). Git backup
   * of the current vault through GitHub. Main keeps the token (safeStorage) and makes every HTTP call; `request`
   * takes a `RepoTransport` method name and its arguments, pinned to the connected repository and branch.
   */
  readonly github?: {
    status(): Promise<DesktopGitStatus>;
    /** Checks the token with one request (`GET /repos/{owner}/{repo}`) and keeps it only when it may push. */
    connect(
      req: DesktopGitConnectRequest,
    ): Promise<DesktopGitReply<{ status: DesktopGitStatus; repo: DesktopRepoInfo }>>;
    /** Forgets the token of the current vault. */
    disconnect(): Promise<void>;
    request(op: string, args: readonly unknown[]): Promise<DesktopGitReply<unknown>>;
    /** Sync state of the current vault, kept by main (never in the page's storage, never in the vault). */
    syncState(op: DesktopSyncStateOp, arg?: unknown): Promise<unknown>;
  };
  /** Signed web-layer updates. Optional: older shells lack it, so the web app feature-detects it. */
  readonly webLayer?: DesktopWebLayer;
  /** Main's messages as in-app modals. Optional: older shells lack it. */
  readonly dialogs?: DesktopDialogs;
  /** Plugin support. Optional: older shells lack it; detected by presence, not by `shellApi`. */
  readonly plugins?: DesktopPlugins;
  /** The embedded server (remote access). Optional: shells before SHELL_API 10 lack it. */
  readonly remoteAccess?: DesktopRemoteAccess;
}

/** Fixed channel names; preload and main both import this table. */
export const CHANNELS = {
  boot: "pp:boot",
  info: "pp:info",
  vaultCurrent: "pp:vault:current",
  vaultRecent: "pp:vault:recent",
  vaultChoose: "pp:vault:choose",
  vaultDefault: "pp:vault:default",
  vaultOpen: "pp:vault:open",
  vaultForget: "pp:vault:forget",
  vaultReveal: "pp:vault:reveal",
  vaultChanged: "pp:vault:changed",
  vaultOpening: "pp:vault:opening",
  scOpen: "pp:sc:open",
  scReq: "pp:sc:req",
  scCancel: "pp:sc:cancel",
  scFrame: "pp:sc:frame",
  scClose: "pp:sc:close",
  windowAlwaysOnTop: "pp:window:always-on-top",
  windowIsAlwaysOnTop: "pp:window:is-always-on-top",
  windowFocus: "pp:window:focus",
  windowTitleBar: "pp:window:title-bar",
  openExternal: "pp:open-external",
  saveFile: "pp:save-file",
  filesOpen: "pp:files:open",
  /** The page subscribed to `filesOpen`: queued files are delivered now. */
  filesReady: "pp:files:ready",
  updateCheck: "pp:update:check",
  updateDownload: "pp:update:download",
  updateInstall: "pp:update:install",
  updateState: "pp:update:state",
  aiKeysHas: "pp:ai:keys:has",
  aiKeysSet: "pp:ai:keys:set",
  aiKeysRemove: "pp:ai:keys:remove",
  aiDeclare: "pp:ai:declare",
  aiConfigure: "pp:ai:configure",
  aiRequest: "pp:ai:request",
  aiAbort: "pp:ai:abort",
  aiEvent: "pp:ai:event",
  aiAgyStatus: "pp:ai:agy:status",
  aiAgyChoose: "pp:ai:agy:choose",
  aiAgyCheck: "pp:ai:agy:check",
  aiAgyConfirm: "pp:ai:agy:confirm",
  aiAgyRun: "pp:ai:agy:run",
  aiAgyAbort: "pp:ai:agy:abort",
  aiAgyEvent: "pp:ai:agy:event",
  githubStatus: "pp:github:status",
  githubConnect: "pp:github:connect",
  githubDisconnect: "pp:github:disconnect",
  githubRequest: "pp:github:request",
  githubSyncState: "pp:github:sync-state",
  webState: "pp:web:state",
  webDownload: "pp:web:download",
  webCancel: "pp:web:cancel",
  webApply: "pp:web:apply",
  webApplyAnyway: "pp:web:apply-anyway",
  webPrepared: "pp:web:prepared",
  webBooted: "pp:web:booted",
  webBootFailed: "pp:web:boot-failed",
  webChanged: "pp:web:changed",
  webPrepare: "pp:web:prepare",
  dialogAsk: "pp:dialog:ask",
  /** The page listens for `dialogAsk`: main shows its messages there from now on. */
  dialogReady: "pp:dialog:ready",
  dialogAnswer: "pp:dialog:answer",
  pluginsDeclareNet: "pp:plugins:declare-net",
  pluginsRequestNet: "pp:plugins:request-net",
  pluginsNarrowNet: "pp:plugins:narrow-net",
  pluginsDownload: "pp:plugins:download",
  remoteState: "pp:remote:state",
  remoteStart: "pp:remote:start",
  remoteStop: "pp:remote:stop",
  remoteAdmin: "pp:remote:admin",
  remotePeer: "pp:remote:peer",
  remoteChanged: "pp:remote:changed",
} as const;

export type DesktopChannel = (typeof CHANNELS)[keyof typeof CHANNELS];

/**
 * How each channel is used: `sync` (renderer `sendSync`, main `ipcMain.on` with a return value), `invoke`
 * (renderer `invoke`, main `ipcMain.handle`), `send` (renderer `send`, main `ipcMain.on`, no reply) or `push`
 * (main `webContents.send` to the page; main registers no handler). Main registers exactly the non-push channels.
 */
export const CHANNEL_KINDS: {
  readonly [K in keyof typeof CHANNELS]: "sync" | "invoke" | "send" | "push";
} = {
  boot: "sync",
  info: "invoke",
  vaultCurrent: "invoke",
  vaultRecent: "invoke",
  vaultChoose: "invoke",
  vaultDefault: "invoke",
  vaultOpen: "invoke",
  vaultForget: "invoke",
  vaultReveal: "invoke",
  vaultChanged: "push",
  vaultOpening: "push",
  scOpen: "invoke",
  scReq: "send",
  scCancel: "send",
  scFrame: "push",
  scClose: "invoke",
  windowAlwaysOnTop: "invoke",
  windowIsAlwaysOnTop: "invoke",
  windowFocus: "invoke",
  windowTitleBar: "invoke",
  openExternal: "invoke",
  saveFile: "invoke",
  filesOpen: "push",
  filesReady: "send",
  updateCheck: "invoke",
  updateDownload: "invoke",
  updateInstall: "invoke",
  updateState: "push",
  aiKeysHas: "invoke",
  aiKeysSet: "invoke",
  aiKeysRemove: "invoke",
  aiDeclare: "invoke",
  aiConfigure: "invoke",
  aiRequest: "send",
  aiAbort: "send",
  aiEvent: "push",
  aiAgyStatus: "invoke",
  aiAgyChoose: "invoke",
  aiAgyCheck: "invoke",
  aiAgyConfirm: "invoke",
  aiAgyRun: "send",
  aiAgyAbort: "send",
  aiAgyEvent: "push",
  githubStatus: "invoke",
  githubConnect: "invoke",
  githubDisconnect: "invoke",
  githubRequest: "invoke",
  githubSyncState: "invoke",
  webState: "invoke",
  webDownload: "invoke",
  webCancel: "invoke",
  webApply: "invoke",
  webApplyAnyway: "invoke",
  webPrepared: "send",
  webBooted: "send",
  webBootFailed: "send",
  webChanged: "push",
  webPrepare: "push",
  dialogAsk: "push",
  dialogReady: "send",
  dialogAnswer: "send",
  pluginsDeclareNet: "invoke",
  pluginsRequestNet: "invoke",
  pluginsNarrowNet: "invoke",
  pluginsDownload: "invoke",
  remoteState: "invoke",
  remoteStart: "invoke",
  remoteStop: "invoke",
  remoteAdmin: "invoke",
  remotePeer: "invoke",
  remoteChanged: "push",
};
