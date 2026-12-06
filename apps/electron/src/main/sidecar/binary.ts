// Where the storage binary lives. Pure so the packaged and development paths are unit-tested.
import { join, resolve } from "node:path";

export function sidecarBinaryPath(o: {
  packaged: boolean;
  resourcesPath: string;
  platform: string;
  /** Directory of the bundled main script (dist/main in the repo). */
  mainDir: string;
  /** `POSTAPAD_BIN`; only honoured when not packaged. */
  override: string | undefined;
}): string {
  const exe = o.platform === "win32" ? "postapad.exe" : "postapad";
  if (o.packaged) return join(o.resourcesPath, "bin", exe);
  if (o.override) return resolve(o.override);
  return resolve(o.mainDir, "..", "..", "..", "..", "target", "debug", exe);
}
