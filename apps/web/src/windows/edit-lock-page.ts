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
    hasFocus: () => typeof document === "undefined" || document.hasFocus(),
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
  });
  return instance;
}
