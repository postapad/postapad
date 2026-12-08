// The edit locks of this page, wired to the browser: Web Locks, the windows channel and window focus.
import { getPlatform } from "../platform";
import { onWindowsMessage, postWindows } from "./channel";
import { EditLocks, localPolicy } from "./edit-lock";
import { noteLockName } from "./route";
import { WRITER_ID, writerLockName } from "../storage/writer-liveness";

const ownId = WRITER_ID;
let instance: EditLocks | null = null;

export function editLocks(): EditLocks {
  instance ??= new EditLocks({
    locks:
      typeof navigator === "undefined" ? undefined : (navigator as { locks?: LockManager }).locks,
    lockName: noteLockName,
    ownId,
    writerLockName,
    send: postWindows,
    listen: onWindowsMessage,
    policy: localPolicy(),
    focusSelf: () => {
      window.focus();
      void getPlatform()
        .desktop?.window.focus()
        .catch(() => undefined);
    },
    // The demo has no other window to race: its locks are the page's own, so a frame that was never clicked still edits.
    hasFocus: () =>
      typeof document === "undefined" || import.meta.env.VITE_DEMO === "1" || document.hasFocus(),
    onFront: (fn) => {
      if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
      const onVisible = () => {
        if (document.visibilityState === "visible" && document.hasFocus()) fn();
      };
      window.addEventListener("focus", fn);
      document.addEventListener("visibilitychange", onVisible);
      return () => {
        window.removeEventListener("focus", fn);
        document.removeEventListener("visibilitychange", onVisible);
      };
    },
    onRestore: (fn) => {
      if (typeof window === "undefined") return () => undefined;
      const onShow = (ev: PageTransitionEvent) => {
        if (ev.persisted) fn();
      };
      window.addEventListener("pageshow", onShow);
      return () => window.removeEventListener("pageshow", onShow);
    },
  });
  return instance;
}
