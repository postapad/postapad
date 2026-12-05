import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildManifest } from "../vite-plugin-pwa";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, p), "utf8");

describe("window controls overlay", () => {
  it("the manifest asks for the overlay and keeps its identity", () => {
    const m = buildManifest("/", read("../src/styles/tokens.css"));
    expect(m.display_override).toEqual(["window-controls-overlay"]);
    expect(m.display).toBe("standalone");
    expect([m.id, m.scope, m.start_url]).toEqual(["/", "/", "/"]);
  });

  it("the shell stylesheet turns the menubar into a drag region with no-drag controls", () => {
    const css = read("../src/shell/shell.css");
    const block = css.slice(css.indexOf("@media (display-mode: window-controls-overlay)"));
    expect(block).toContain("titlebar-area-height");
    expect(block).toContain("titlebar-area-x");
    expect(block).toContain("titlebar-area-width");
    expect(block).toMatch(/\.menubar-wrap \{[^}]*app-region: drag/s);
    expect(block).toMatch(/\.menu-pop,[^}]*app-region: no-drag/s);
    expect(block).toContain(".update-badge");
    expect(block).toContain('[aria-modal="true"]');
    expect(css).toMatch(/display-mode: standalone\)[^{]*\{\s*\.app-name \{\s*display: none/);
  });

  it("the welcome heading is gone from the editor and the dictionaries", () => {
    expect(read("../src/editor/EditorPane.tsx")).not.toMatch(/app\.welcome|<h1/);
    expect(read("../src/i18n/en.json")).not.toContain("Welcome to");
    expect(read("../src/i18n/ko.json")).not.toContain("환영합니다");
  });
});
