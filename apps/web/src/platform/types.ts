// The one seam between the web app and what hosts it. The browser build and the desktop shell both run this code;
// everything that differs goes through `PlatformBridge` (the web app never imports Electron).
import type { PostapadDesktop } from "@postapad/core";
import type { HelloResult, HostFrame, SidecarFrame } from "@postapad/sidecar-client";

/** `window.postapadDesktop` with the wire types of the sidecar protocol filled in. */
export type DesktopApi = PostapadDesktop<SidecarFrame | HostFrame, HelloResult>;
/** The AI part of the desktop API; shells below API 6 have none (`DesktopApi["ai"]` is then undefined). */
export type DesktopAi = NonNullable<DesktopApi["ai"]>;

export type PlatformKind = "web" | "desktop";

export interface PlatformBridge {
  readonly kind: PlatformKind;
  /** Offline cache, install prompt, update badge and storage persistence: the browser's own features. */
  readonly hasPwa: boolean;
  /** Opens an http(s) or mailto address outside the app. Resolves false when refused. */
  openExternal(url: string): Promise<boolean>;
  /** The desktop shell's API; null in the browser. */
  readonly desktop: DesktopApi | null;
}
