import { expect, test as base, type Page } from "@playwright/test";

export interface Problems {
  csp: string[];
  console: string[];
  pageErrors: string[];
  /** Every URL the page and its frames asked for. */
  requests: string[];
}

/**
 * Extended `test` for the demo build: every test fails on a CSP violation, console error or uncaught page error, and
 * records every request. Unlike the app's own fixture it writes nothing into the page's storage: the demo keeps
 * nothing, and the tests prove it.
 */
export const test = base.extend<{ problems: Problems }>({
  problems: [
    async ({ page }, use) => {
      const problems: Problems = { csp: [], console: [], pageErrors: [], requests: [] };
      await page.exposeFunction("__reportCsp", (msg: string) => problems.csp.push(msg));
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) => {
          (window as unknown as { __reportCsp: (m: string) => void }).__reportCsp(
            `${e.violatedDirective} blocked ${e.blockedURI}`,
          );
        });
      });
      page.on("request", (r) => problems.requests.push(r.url()));
      page.on("console", (m) => {
        // With several frames on one page, the browser sometimes refuses a focus call that no click asked for (an
        // opening dialog or palette focusing its field). It is a notice about focus only; nothing is lost.
        if (
          m.type() === "error" &&
          !/^Permissions policy violation: focus-without-user-activation/.test(m.text())
        )
          problems.console.push(m.text());
      });
      page.on("pageerror", (e) => {
        if (/^ResizeObserver loop/.test(e.message)) return;
        problems.pageErrors.push(String(e));
      });
      await use(problems);
      expect(
        { ...problems, requests: [] },
        "CSP violations / console errors / page errors",
      ).toEqual({
        csp: [],
        console: [],
        pageErrors: [],
        requests: [],
      });
    },
    { auto: true },
  ],
});

export { expect };

/** Requests that left the demo's own folder (the harness page of the framed tests is not one). */
export const outsideDemo = (problems: Problems, origin: string): string[] =>
  problems.requests.filter(
    (u) =>
      !u.startsWith(`${origin}/demo/`) &&
      !u.startsWith("data:") &&
      !u.startsWith("blob:") &&
      !u.endsWith("/demo-harness.html"),
  );

/** What the origin itself holds (real stores, not the page's in-memory ones): read from a plain file of the demo. */
export async function originStores(page: Page, origin: string) {
  await page.goto(`${origin}/demo/theme-boot.js`);
  return page.evaluate(async () => {
    const entries: string[] = [];
    try {
      const root = await navigator.storage.getDirectory();
      for await (const [name] of (
        root as unknown as { entries(): AsyncIterable<[string, unknown]> }
      ).entries())
        entries.push(name);
    } catch {
      // The file system of the origin cannot be opened at all (Playwright's WebKit refuses it): nothing in it to list.
    }
    return {
      databases: (await indexedDB.databases()).map((d) => d.name),
      localStorage: Object.keys(localStorage),
      sessionStorage: Object.keys(sessionStorage),
      workers: (await navigator.serviceWorker.getRegistrations()).length,
      caches: await caches.keys(),
      opfs: entries,
    };
  });
}
