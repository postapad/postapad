import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { ceremony, enclosingRepo } from "./web-signing-keygen.mjs";

const SCRIPT = fileURLToPath(new URL("./web-signing-keygen.mjs", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "keygen-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("web-signing-keygen", () => {
  it("writes two PEM files and prints public data only", () => {
    const out = join(root, "keys");
    const lines: string[] = ceremony(out);
    const text = lines.join("\n");
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("BEGIN");
    const files = readdirSync(out).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^postapad-web-active-[0-9a-f]{16}\.pem$/);
    expect(files[1]).toMatch(/^postapad-web-standby-[0-9a-f]{16}\.pem$/);
    if (process.platform !== "win32")
      expect(statSync(join(out, files[0]!)).mode & 0o777).toBe(0o600);

    const json = JSON.parse(lines[lines.length - 1]!) as {
      id: string;
      spki: string;
      role: string;
    }[];
    expect(json.map((k) => k.role)).toEqual(["active", "standby"]);
    for (const k of json) {
      const pem = readFileSync(join(out, `postapad-web-${k.role}-${k.id}.pem`), "utf8");
      const priv = createPrivateKey(pem);
      expect(priv.asymmetricKeyType).toBe("ed25519");
      const spki = createPublicKey(priv).export({ format: "der", type: "spki" }).toString("base64");
      expect(spki).toBe(k.spki);
      expect(text).toContain(`sha256:${k.id.match(/.{4}/g)!.join(" ")}`);
    }
  });

  it("refuses a directory inside a git repository", () => {
    const inside = join(REPO, "never-created-keys");
    expect(enclosingRepo(inside)).not.toBeNull();
    expect(() => ceremony(inside)).toThrow(/outside any git repository/);
    const r = spawnSync(process.execPath, [SCRIPT, "--out", inside], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).not.toContain("PRIVATE KEY");
  });

  it("does not overwrite an existing key file and needs --out", () => {
    const out = join(root, "twice");
    ceremony(out);
    // New keys have new ids, so a second run adds files instead of replacing the first pair.
    ceremony(out);
    expect(readdirSync(out)).toHaveLength(4);
    expect(spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" }).status).toBe(2);
  });
});
