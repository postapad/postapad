// Shared helpers for specs that connect Settings > Git backup to the fake GitHub: routes the page's
// https://api.github.com requests to the fake, gives the fake real git blob ids (the app hashes files that way) and
// connects through the settings dialog.
import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  FakeGitHub,
  type FakeGitHubOptions,
} from "../../../../packages/git-sync/test/support/fake-github";
import { openSettingsCategory } from "./settings";
import { expect } from "../fixtures";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
  "access-control-expose-headers": "*",
};

export const GIT_TOKEN = `github_pat_${"x".repeat(40)}`;

/** The profile's startup flag that lets the page contact the GitHub API (src/git/origin-flag.ts). */
const FLAG_KEY = "postapad:git-backup";

/** Routes GitHub to `fake` and sets the startup flag (reloading a page that is already open), as Settings' "Reload and allow GitHub" would. */
export async function routeGithub(page: Page, fake: FakeGitHub): Promise<void> {
  await page.addInitScript((k) => localStorage.setItem(k, "1"), FLAG_KEY);
  if (page.url() !== "about:blank") {
    await page.evaluate((k) => localStorage.setItem(k, "1"), FLAG_KEY);
    await page.reload();
    await page.waitForFunction(() => "__postapadTest" in globalThis);
  }
  await page.route("https://api.github.com/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const res = await fake.fetch(req.url(), {
      method: req.method(),
      headers: Object.fromEntries(
        Object.entries(await req.allHeaders()).map(([k, v]) => [
          k.replace(/(^|-)([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase()),
          v,
        ]),
      ),
      ...(req.postData() === null ? {} : { body: req.postData()! }),
    });
    const headers: Record<string, string> = { ...CORS, "content-type": "application/json" };
    for (const h of ["etag", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"]) {
      const v = res.headers.get(h);
      if (v !== null) headers[h] = v;
    }
    await route.fulfill({ status: res.status, headers, body: await res.text() });
  });
}

export function makeFake(options: FakeGitHubOptions = {}): FakeGitHub {
  const fake = new FakeGitHub({ owner: "octo", name: "notes", token: GIT_TOKEN, ...options });
  const internals = fake as unknown as {
    blobs: Map<string, Uint8Array>;
    storeBlob(bytes: Uint8Array): string;
  };
  internals.storeBlob = (bytes) => {
    const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    internals.blobs.set(sha, bytes);
    return sha;
  };
  return fake;
}

export async function openSettings(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "git");
  return dialog;
}

export async function connectGit(page: Page) {
  const dialog = await openSettings(page);
  await dialog.getByTestId("git-repo-input").fill("octo/notes");
  await dialog.getByTestId("git-token-input").fill(GIT_TOKEN);
  await dialog.getByTestId("git-dont-remember").check();
  await dialog.getByTestId("git-connect").click();
  await expect(dialog.getByTestId("git-connected")).toBeVisible();
  return dialog;
}
