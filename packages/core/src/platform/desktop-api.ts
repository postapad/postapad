// Types of `window.postapadDesktop` plus the fixed channel names (no DOM, Node or Electron imports). The shell
// (preload and main) and the web app's platform bridge share this one definition.
import type { Unsubscribe } from "../storage/types";

export const DESKTOP_GLOBAL = "postapadDesktop";
/** Increases whenever this interface gains or changes a member. The web app feature-detects by it. */
export const SHELL_API = 3;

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
    choose(): Promise<VaultRef | null>;
    openDefault(): Promise<VaultRef>;
    open(vaultId: string): Promise<VaultRef>;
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
};
