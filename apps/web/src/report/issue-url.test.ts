import { describe, expect, it } from "vitest";
import { ENVIRONMENT_FIELD, MAX_ENVIRONMENT_CHARS, environmentText, issueUrl } from "./issue-url";

const facts = {
  app: "0.95.0",
  web: "desktop" as const,
  shell: "0.9.0",
  os: "windows / x64",
  uiStyle: "cubical",
  language: "ko",
  screen: "1920x1080 @1x, window 1200x800",
};

describe("issue form address", () => {
  it("points at the right form and fills the Environment field", () => {
    const u = new URL(issueUrl("bug", facts));
    expect(u.origin + u.pathname).toBe("https://github.com/postapad/postapad/issues/new");
    expect(u.searchParams.get("template")).toBe("bug_report.yml");
    const env = JSON.parse(u.searchParams.get(ENVIRONMENT_FIELD)!) as Record<string, string>;
    expect(env).toMatchObject({
      app: "0.95.0",
      runtime: "desktop",
      desktopShell: "0.9.0",
      language: "ko",
    });
    expect(new URL(issueUrl("feature", facts)).searchParams.get("template")).toBe(
      "feature_request.yml",
    );
  });

  it("carries only the known technical fields", () => {
    const sneaky = { ...facts, title: "My secret diary", path: "/home/me/vault", key: "sk-abc" };
    const text = environmentText(sneaky);
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(
      ["app", "desktopShell", "language", "os", "runtime", "screen", "uiStyle"].sort(),
    );
    expect(text).not.toMatch(/secret|vault|sk-abc/);
  });

  it("caps the length and strips control characters", () => {
    const long = { ...facts, os: "x".repeat(5000), screen: "a\nb\u0000c" };
    const text = environmentText(long);
    expect(text.length).toBeLessThanOrEqual(MAX_ENVIRONMENT_CHARS);
    expect(issueUrl("bug", long).length).toBeLessThan(4000);
    expect((JSON.parse(text) as { screen: string }).screen).toBe("a b c");
  });
});
