// Whether the git backup can run here. The web build always can; a desktop shell can only when its bridge has the
// optional `github` group (shells before API 6 lack it), so the backup UI and commands stay hidden or disabled
// there and nothing calls into the missing group.
import { getPlatform, type PlatformBridge } from "../platform";

export function gitBackupAvailable(platform: PlatformBridge = getPlatform()): boolean {
  return !platform.desktop || platform.desktop.github !== undefined;
}
