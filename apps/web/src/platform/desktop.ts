import type { DesktopApi, PlatformBridge } from "./types";

/** The desktop app: the folder vault through the sidecar, outside links through the shell. */
export function createDesktopPlatform(api: DesktopApi): PlatformBridge {
  return {
    kind: "desktop",
    hasPwa: false,
    openExternal: (url) => api.openExternal(url),
    desktop: api,
  };
}
