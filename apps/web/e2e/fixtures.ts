import { expect, test as base } from "@playwright/test";

export interface Problems {
  csp: string[];
  console: string[];
  pageErrors: string[];
}

/**
 * Extended `test`: every test fails on any CSP violation, console error or
 * uncaught page error. A test that deliberately provokes one calls
 * `allowProblems()` and asserts on the returned collection itself.
 */
export const test = base.extend<{
  problems: Problems;
  allowProblems: () => Problems;
}>({
  problems: [
    async ({ page }, use, testInfo) => {
      const problems: Problems = { csp: [], console: [], pageErrors: [] };
      await page.exposeFunction("__reportCsp", (msg: string) => problems.csp.push(msg));
      // Most specs make a new note and open another before typing; the app would remove the untouched one. Off unless
      // a spec sets it (prune-empty.spec.ts turns it on).
      await page.addInitScript(() => {
        try {
          const k = "postapad:settings";
          const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
          if (!("discardUntouchedNewNotes" in cur))
            localStorage.setItem(k, JSON.stringify({ ...cur, discardUntouchedNewNotes: false }));
        } catch {
          /* no storage */
        }
      });
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) => {
          (window as unknown as { __reportCsp: (m: string) => void }).__reportCsp(
            `${e.violatedDirective} blocked ${e.blockedURI}`,
          );
        });
      });
      // WebKit reports a fetch that a reload cancels as a failed load, as a console error or an uncaught error. The app
      // seeds its bundled plugin packages on the first start, so a test that reloads right after the first load cancels
      // one of those; nothing is lost (the seeding starts over on the next start).
      const cancelledPluginFetch = (text: string) =>
        /(?:^|: )Fetch API cannot load .*\/plugins\/\S+\.postapad-plugin due to access control checks/.test(
          text,
        );
      page.on("console", (m) => {
        if (m.type() === "error" && !cancelledPluginFetch(m.text()))
          problems.console.push(m.text());
      });
      page.on("pageerror", (e) => {
        // Browsers report a ResizeObserver callback that changes layout again in the same frame as an error event. The
        // spec treats it as benign (nothing is lost, the next frame delivers the rest); it is not an app failure.
        if (
          /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/.test(
            e.message,
          )
        )
          return;
        if (cancelledPluginFetch(e.message) || cancelledPluginFetch(String(e))) return;
        problems.pageErrors.push(String(e));
      });

      await use(problems);

      if (!testInfo.annotations.some((a) => a.type === "problems-allowed")) {
        expect(problems, "CSP violations / console errors / page errors").toEqual({
          csp: [],
          console: [],
          pageErrors: [],
        });
      }
    },
    { auto: true },
  ],
  allowProblems: async ({ problems }, use, testInfo) => {
    await use(() => {
      testInfo.annotations.push({ type: "problems-allowed" });
      return problems;
    });
  },
});

export { expect };

/**
 * Turns "Record resolve time" off before every page load (keeping other stored settings), for specs that check the
 * exact bytes of a toggle without a stamp. The stamp itself is covered by resolve-stamps.spec.ts.
 */
export async function stampsOff(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(() => {
    const k = "postapad:settings";
    const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(k, JSON.stringify({ ...cur, resolveStamps: false }));
  });
}
