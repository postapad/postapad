// Which folders may be chosen as a vault (docs/desktop/ELECTRON-SECURITY.md section 9). Pure.
import { posix, win32 } from "node:path";

export interface ForbiddenContext {
  platform: string;
  home: string;
  userData: string;
  appInstall: string;
  /** Windows folder, Program Files, ProgramData, /usr, /etc ... */
  systemDirs: readonly string[];
}

export type FolderProblem =
  "not-absolute" | "drive-root" | "home" | "system" | "app" | "inside-vault-data";

export function checkChosenFolder(path: string, ctx: ForbiddenContext): FolderProblem | null {
  const p = ctx.platform === "win32" ? win32 : posix;
  if (!p.isAbsolute(path)) return "not-absolute";
  const norm = (x: string): string => {
    let r = p.resolve(x);
    if (r.length > p.parse(r).root.length) r = r.replace(/[\\/]+$/, "");
    return ctx.platform === "win32" || ctx.platform === "darwin" ? r.toLowerCase() : r;
  };
  const target = norm(path);
  if (p.parse(path).root !== "" && norm(p.parse(path).root) === target) return "drive-root";
  if (target === norm(ctx.home)) return "home";
  const within = (parent: string): boolean => {
    const n = norm(parent);
    return target === n || target.startsWith(n + p.sep);
  };
  if (ctx.systemDirs.some((d) => d !== "" && within(d))) return "system";
  if (within(ctx.appInstall) || within(ctx.userData)) return "app";
  if (target.split(/[\\/]/).includes(".postapad")) return "inside-vault-data";
  return null;
}

/** True when `child` is `root` or below it (separator boundary, case-insensitive on Windows). */
export function isInside(root: string, child: string, platform: string): boolean {
  const p = platform === "win32" ? win32 : posix;
  const fold = (x: string): string => (platform === "win32" ? x.toLowerCase() : x);
  const rel = p.relative(fold(p.resolve(root)), fold(p.resolve(child)));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + p.sep) && !p.isAbsolute(rel));
}
