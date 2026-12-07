// Routes the page's https://api.github.com requests (the real app path: connect in Settings, press Sync) to the fake
// GitHub (packages/git-sync/test/support/fake-github.ts). Works for a page or a whole browser context (several tabs).
import type { BrowserContext, Page } from "@playwright/test";
import {
  FakeGitHub,
  type FakeGitHubOptions,
} from "../../../../packages/git-sync/test/support/fake-github";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
  "access-control-expose-headers": "*",
};

export const E2E_TOKEN = `github_pat_${"x".repeat(40)}`;

/** A fake with the e2e token, real git blob ids (the app hashes files that way) and the owner/name `octo/notes`. */
export const makeFake = (over: FakeGitHubOptions = {}): FakeGitHub =>
  new FakeGitHub({ owner: "octo", name: "notes", token: E2E_TOKEN, gitBlobIds: true, ...over });

/** Holds every answer until `current` resolves (set it to `null` to let requests through). */
export interface Hold {
  current: Promise<void> | null;
}

/** The profile's startup flag that lets the page contact the GitHub API (src/git/origin-flag.ts). */
const FLAG_KEY = "postapad:git-backup";

/**
 * Routes the target's GitHub requests to `fake`. Returns the requests seen (also the unanswered ones). Unless
 * `allowOrigin` is false it also sets the startup flag and reloads the pages that are open, as the Settings > Git
 * backup "Reload and allow GitHub" step would, so a test can go straight to connecting.
 */
export async function routeGithub(
  target: Page | BrowserContext,
  fake: FakeGitHub,
  hold: Hold = { current: null },
  allowOrigin = true,
): Promise<string[]> {
  const seen: string[] = [];
  if (allowOrigin) {
    await target.addInitScript((k) => localStorage.setItem(k, "1"), FLAG_KEY);
    const pages = "pages" in target ? target.pages() : [target];
    for (const p of pages) {
      await p.evaluate((k) => localStorage.setItem(k, "1"), FLAG_KEY);
      await p.reload();
      await p.waitForFunction(() => "__postapadTest" in globalThis);
    }
  }
  await target.route("https://api.github.com/**", async (route) => {
    const req = route.request();
    seen.push(`${req.method()} ${req.url()}`);
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    if (hold.current) await hold.current;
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
  return seen;
}

/** The message of the commit the branch points at (the fake keeps commits private). */
export function headCommitMessage(fake: FakeGitHub): string | null {
  const internals = fake as unknown as {
    commits: Map<string, { message: string }>;
  };
  const head = fake.head();
  return head === null ? null : (internals.commits.get(head)?.message ?? null);
}

/** Changes the repository's visibility as GitHub would report it from now on. */
export function setVisibility(fake: FakeGitHub, visibility: "public" | "private"): void {
  (fake as unknown as { options: { visibility?: string } }).options.visibility = visibility;
}
