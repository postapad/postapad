// The edit locks of this page, wired to the browser: Web Locks, the windows channel and window focus.
import { getPlatform } from "../platform";
import { onWindowsMessage, postWindows } from "./channel";
import { EditLocks, localPolicy } from "./edit-lock";
import { noteLockName } from "./route";

const ownId = crypto.randomUUID();
let instance: EditLocks | null = null;

export function editLocks(): EditLocks {
  instance ??= new EditLocks({
    locks:
      typeof navigator === "undefined" ? undefined : (navigator as { locks?: LockManager }).locks,
    lockName: noteLockName,
    ownId,
    send: postWindows,
    listen: onWindowsMessage,
    policy: localPolicy(),
    focusSelf: () => {
      window.focus();
      void getPlatform()
        .desktop?.window.focus()
        .catch(() => undefined);
    },
  });
  return instance;
}
