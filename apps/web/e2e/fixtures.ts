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
  catOn: boolean;
}>({
  // The app ships with the cat off. Other specs keep it off even if a test turned it on;
  // cat.spec.ts sets catOn, which turns it on once (a test may still turn it off and reload).
  catOn: [false, { option: true }],
  problems: [
    async ({ page, catOn }, use, testInfo) => {
      await page.addInitScript((on: boolean) => {
        // Runs in every frame of the page; sandboxed or opaque-origin frames have no localStorage.
        try {
          const k = "postapad:settings";
          const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
          if (on && "cat" in cur) return;
          localStorage.setItem(k, JSON.stringify({ ...cur, cat: on }));
        } catch {
          /* no storage in this frame */
        }
      }, catOn);
      const problems: Problems = { csp: [], console: [], pageErrors: [] };
      await page.exposeFunction("__reportCsp", (msg: string) => problems.csp.push(msg));
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) => {
          (window as unknown as { __reportCsp: (m: string) => void }).__reportCsp(
            `${e.violatedDirective} blocked ${e.blockedURI}`,
          );
        });
      });
      page.on("console", (m) => {
        if (m.type() === "error") problems.console.push(m.text());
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
