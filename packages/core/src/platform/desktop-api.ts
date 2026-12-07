// Types of `window.postapadDesktop` plus the fixed channel names (no DOM, Node or Electron imports). The shell
// (preload and main) and the web app's platform bridge share this one definition.
import type { Unsubscribe } from "../storage/types";

export const DESKTOP_GLOBAL = "postapadDesktop";
/** Increases whenever this interface gains or changes a member. The web app feature-detects by it. */
export const SHELL_API = 5;
/**
 * Lowest SHELL_API the web build needs; written to release.json `minShell`. A shell below it gets the plain web
 * bridge. Bump only when web code stops feature-detecting a member (a downloaded web layer may run on an older
 * shell, so raising SHELL_API alone must never lock one out).
 */
export const MIN_SHELL = 4;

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
  | { readonly state: "error"; readonly message: string; readonly releasesUrl: string };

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

export type SaveKind = "zip" | "md" | "pdf" | "json";

/** What `saveFile` sends: a bare file name (never a path), the bytes and the kind that picks the dialog filter. */
export interface SaveFileRequest {
  readonly suggestedName: string;
  readonly bytes: Uint8Array;
  readonly kind: SaveKind;
}

export type SaveFileResult = "saved" | "cancelled";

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
  /** Signed web-layer updates. Optional: older shells lack it, so the web app feature-detects it. */
  readonly webLayer?: DesktopWebLayer;
  /** Main's messages as in-app modals. Optional: older shells lack it. */
  readonly dialogs?: DesktopDialogs;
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
};
