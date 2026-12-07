// A synchronous memory of "this profile has a git backup", so the connect lock (src/net/connect-lock.ts) can admit the
// GitHub API at startup, before any storage can be read. Without the flag nothing but the own origin is reachable. The
// flag only widens what the page may contact; the token and the repository stay in the profile's git database.
import { names } from "../profiles/active";

export function gitOriginWanted(): boolean {
  try {
    return globalThis.localStorage.getItem(names().gitBackupFlag) === "1";
  } catch {
    return false;
  }
}

export function setGitOriginWanted(on: boolean): void {
  try {
    if (on) globalThis.localStorage.setItem(names().gitBackupFlag, "1");
    else globalThis.localStorage.removeItem(names().gitBackupFlag);
  } catch {
    /* storage unavailable: the lock then stays closed, which is the safe side */
  }
}
