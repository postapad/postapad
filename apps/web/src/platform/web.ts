import type { PlatformBridge } from "./types";

/** The browser (and installed PWA): IndexedDB storage, service worker, new tabs for outside links. */
export const webPlatform: PlatformBridge = {
  kind: "web",
  hasPwa: true,
  openExternal: (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
    return Promise.resolve(true);
  },
  desktop: null,
};
