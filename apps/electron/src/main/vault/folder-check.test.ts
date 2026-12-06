import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkChosenFolder,
  checkChosenFolderResolved,
  isInside,
  type ForbiddenContext,
} from "./folder-check";

const win: ForbiddenContext = {
  platform: "win32",
  home: "C:\\Users\\kim",
  userData: "C:\\Users\\kim\\AppData\\Roaming\\Postapad",
  appInstall: "C:\\Users\\kim\\AppData\\Local\\Programs\\Postapad",
  systemDirs: ["C:\\Windows", "C:\\Program Files", "C:\\ProgramData"],
};

describe("chosen vault folder", () => {
  it("refuses drive roots, home, system, app and vault-internal folders", () => {
    expect(checkChosenFolder("C:\\", win)).toBe("drive-root");
    expect(checkChosenFolder("D:\\", win)).toBe("drive-root");
    expect(checkChosenFolder("c:\\users\\kim\\", win)).toBe("home");
    expect(checkChosenFolder("C:\\Windows\\System32", win)).toBe("system");
    expect(checkChosenFolder("C:\\Program Files", win)).toBe("system");
    expect(checkChosenFolder(win.userData + "\\logs", win)).toBe("app");
    expect(checkChosenFolder("C:\\Users\\kim\\Notes\\.postapad", win)).toBe("inside-vault-data");
    expect(checkChosenFolder("Documents\\Notes", win)).toBe("not-absolute");
  });
  it("accepts ordinary folders, including ones beside a system name", () => {
    expect(checkChosenFolder("C:\\Users\\kim\\Documents\\Postapad", win)).toBeNull();
    expect(checkChosenFolder("D:\\Notes", win)).toBeNull();
    expect(checkChosenFolder("C:\\Windows Notes", win)).toBeNull();
  });
  it("works for posix paths", () => {
    const posix: ForbiddenContext = {
      ...win,
      platform: "linux",
      home: "/home/kim",
      userData: "/home/kim/.config/Postapad",
      appInstall: "/opt/Postapad",
      systemDirs: ["/usr", "/etc"],
    };
    expect(checkChosenFolder("/", posix)).toBe("drive-root");
    expect(checkChosenFolder("/home/kim", posix)).toBe("home");
    expect(checkChosenFolder("/usr/share/x", posix)).toBe("system");
    expect(checkChosenFolder("/home/kim/Notes", posix)).toBeNull();
  });
  it("tests containment at a separator boundary", () => {
    expect(isInside("C:\\V", "c:\\v\\a\\b.md", "win32")).toBe(true);
    expect(isInside("C:\\V", "C:\\Vault2\\a.md", "win32")).toBe(false);
    expect(isInside("C:\\V", "C:\\V\\..\\x.md", "win32")).toBe(false);
    expect(isInside("/v", "/v/..x/a.md", "linux")).toBe(true);
  });
});

describe("chosen vault folder behind a link", () => {
  it("refuses a link into a forbidden folder and accepts a link to an ordinary one", () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "postapad-fc-")));
    try {
      const home = join(base, "home");
      const ok = join(base, "ok");
      mkdirSync(home);
      mkdirSync(ok);
      const ctx: ForbiddenContext = {
        platform: process.platform,
        home,
        userData: join(base, "userdata"),
        appInstall: join(base, "app"),
        systemDirs: [],
      };
      symlinkSync(home, join(base, "to-home"), "junction");
      symlinkSync(ok, join(base, "to-ok"), "junction");
      expect(checkChosenFolder(join(base, "to-home"), ctx)).toBeNull();
      expect(checkChosenFolderResolved(join(base, "to-home"), ctx)).toBe("home");
      expect(checkChosenFolderResolved(join(base, "to-ok"), ctx)).toBeNull();
      expect(checkChosenFolderResolved(join(base, "missing"), ctx)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
