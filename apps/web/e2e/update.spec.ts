import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "./fixtures";

const NEW_CACHE = "postapad-00000000000000aa";
const FAKE_RELEASE = {
  version: "99.0.0",
  notes: [
    {
      version: "99.0.0",
      en: "English notes for the newest release",
      ko: "최신 릴리스의 한국어 노트",
    },
    {
      version: "50.0.0",
      en: "English notes for the middle release",
      ko: "중간 릴리스의 한국어 노트",
    },
    { version: "0.0.1", en: "Ancient release, already installed", ko: "이미 설치된 오래된 릴리스" },
  ],
};

/**
 * A small proxy in front of the preview server. Once `newRelease` is set it serves a different /sw.js (another cache
 * name and its own release.json), so the browser sees a new release that installs and then waits. Everything else,
 * including the precache downloads, comes from the real server. (Playwright cannot intercept worker script updates.)
 */
/** Number of entries in the new release's cache (0 when it does not exist). */
const newCacheSize = (page: import("@playwright/test").Page) =>
  page.evaluate(async (name) => {
    if (!(await caches.has(name))) return 0;
    return (await (await caches.open(name)).keys()).length;
  }, NEW_CACHE);

/** Presses Download in the open update dialog and waits until it has turned into Reload now. */
async function download(page: import("@playwright/test").Page) {
  await expect(page.getByTestId("update-reload")).toHaveCount(0);
  await page.getByTestId("update-get").click();
  await expect(page.getByTestId("update-reload")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("update-get")).toHaveCount(0);
  await expect(page.getByTestId("update-row-progress")).toContainText("100% Downloaded");
}
interface NewRelease {
  /** Version in the new release.json (default 99.0.0). */
  version?: string;
  /** A path left out of the new release: not precached by the new worker and 404 from the server. */
  drop?: string;
  /** `packages` of the new release.json (left out: an older release without a list). */
  packages?: string[];
}

async function startProxy(upstream: string): Promise<{
  url: string;
  setNewRelease: (opts?: NewRelease) => void;
  close: () => Promise<void>;
}> {
  let newRelease: NewRelease | null = null;
  const server = createServer((req, res) => {
    void (async () => {
      if (newRelease?.drop && req.url === newRelease.drop) {
        res.writeHead(404);
        res.end();
        return;
      }
      // The preview server listens on 127.0.0.1 (playwright.config.ts); "localhost" may resolve to ::1 first.
      const r = await fetch(upstream.replace("//localhost:", "//127.0.0.1:") + (req.url ?? "/"), {
        headers: { "cache-control": "no-cache" },
      });
      let body: Buffer | string = Buffer.from(await r.arrayBuffer());
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k))
          headers[k] = v;
      });
      if (newRelease && req.url === "/sw.js") {
        const release = {
          ...FAKE_RELEASE,
          version: newRelease.version ?? FAKE_RELEASE.version,
          ...(newRelease.packages ? { packages: newRelease.packages } : {}),
        };
        const drop = newRelease.drop;
        const text = body
          .toString("utf8")
          .replace(
            /const CACHE_NAME = "postapad-[0-9a-f]{16}";/,
            `const CACHE_NAME = "${NEW_CACHE}";`,
          )
          .replace(/const PRECACHE = [^(\n]*\((\[[^\]]*\])\);/, (_m, list: string) => {
            const urls = (JSON.parse(list) as string[]).filter((u) => u !== drop);
            return `const PRECACHE = ${JSON.stringify(urls)};`;
          });
        const prelude =
          `const __f = self.fetch.bind(self);
` +
          `self.fetch = (r, ...a) => new Request(r).url.endsWith("/release.json")
` +
          `  ? Promise.resolve(new Response(${JSON.stringify(JSON.stringify(release))}, { headers: { "content-type": "application/json" } }))
` +
          `  : __f(r, ...a);
`;
        body = prelude + text;
      }
      res.writeHead(r.status, headers);
      res.end(body);
    })().catch((err: unknown) => {
      console.error(`update.spec proxy: ${req.url ?? "/"} failed:`, err);
      res.writeHead(502);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://localhost:${port}`,
    setNewRelease: (opts = {}) => {
      newRelease = opts;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // keep-alive connections of a still open page would hold close() open
      }),
  };
}

let open: Array<{ close: () => Promise<void> }> = [];
async function openProxy(upstream: string) {
  const p = await startProxy(upstream);
  open.push(p);
  return p;
}
test.afterEach(async () => {
  await Promise.all(open.map((p) => p.close()));
  open = [];
});

test("a found release downloads only on Download, which then turns into Reload now; it saves first, then switches", async ({
  page,
  baseURL,
}) => {
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });
  await page.reload(); // the page is now controlled by the worker
  await expect(page.getByTestId("new-note")).toBeVisible();
  const current = await page.locator('meta[name="postapad-version"]').getAttribute("content");
  expect(current).toMatch(/^\d+\.\d+\.\d+$/);
  await expect(page.getByTestId("update-badge")).toHaveCount(0);

  // Help > Check for updates with nothing new says so.
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  // The up-to-date dialog shows every row; nothing is left out because there is nothing to update.
  await expect(page.getByTestId("update-status")).toContainText("You are on the latest version");
  for (const id of ["current", "latest", "status", "size", "after", "download", "progress"])
    await expect(page.getByTestId(`update-row-${id}`)).toBeVisible();
  await expect(page.getByTestId("update-versions")).toContainText(current!);
  await expect(page.getByTestId("update-row-latest")).toContainText("Same as current");
  await expect(page.getByTestId("update-row-status")).toContainText("Up to date");
  await expect(page.getByTestId("update-row-after")).toContainText(/\d+(\.\d)? (MB|KB)/);
  await expect(page.getByTestId("update-row-download")).toContainText("0 B");
  await expect(page.getByTestId("update-row-progress")).toContainText("100% Nothing to download");
  await expect(page.getByTestId("update-row-size")).toContainText(/\d+(\.\d)? (MB|KB)/);
  await expect(page.getByTestId("update-last-checked")).toContainText("Last checked:");
  await expect(page.getByTestId("update-meta")).toContainText("every hour");
  await expect(page.getByTestId("update-notes")).toHaveCount(0);
  await expect(page.getByTestId("update-close")).toBeFocused();
  await expect(page.getByTestId("update-check")).toBeEnabled();
  await page.getByTestId("update-check").click();
  await expect(page.getByTestId("update-status")).toContainText("You are on the latest version");
  await page.getByTestId("update-close").click();

  proxy.setNewRelease();
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-row-latest")).toContainText("99.0.0", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("update-row-status")).toContainText("Update available");
  await expect(page.getByTestId("update-versions")).toContainText(current!);
  const notes = page.getByTestId("update-notes");
  await expect(notes).toContainText("English notes for the newest release");
  await expect(notes).toContainText("English notes for the middle release");
  await expect(notes).not.toContainText("Ancient release");
  // This fake release carries no package list: the dialog says so instead of guessing.
  await expect(page.getByTestId("update-packages-unknown")).toHaveText(
    "Package list not available",
  );
  // Found, not downloaded: only the release info is in the new cache, and the dialog offers Download.
  await expect(page.getByTestId("update-row-progress")).toContainText("0% Not downloaded yet");
  await expect(page.getByTestId("update-get")).toHaveText("Download");
  await expect(page.getByTestId("update-how")).toContainText("Nothing is downloaded until");
  expect(await newCacheSize(page)).toBe(1);
  await page.getByTestId("update-close").click();
  await expect(page.getByTestId("update-dialog")).not.toBeVisible();
  await expect(page.getByTestId("update-badge")).toBeVisible(); // still offered, nothing reloaded
  // Another check finds the same release and still downloads nothing.
  await page.getByTestId("update-badge").click();
  await expect(page.getByTestId("update-get")).toBeVisible();
  expect(await newCacheSize(page)).toBe(1);
  await page.getByTestId("update-close").click();

  // Type, then reload at once: the text must be written before the worker is switched.
  await page.getByTestId("new-note").click();
  const cm = page.locator(".editor-host .cm-content");
  await expect(cm).toHaveAttribute("contenteditable", "true");
  await cm.click();
  await page.keyboard.type("unsaved words", { delay: 10 });
  await page.evaluate(() => {
    const w = window as unknown as { __marker: string; __pendingAtSwitch: boolean | null };
    w.__marker = "same page";
    w.__pendingAtSwitch = null;
    const post = ServiceWorker.prototype.postMessage;
    ServiceWorker.prototype.postMessage = function (this: ServiceWorker, ...args: unknown[]) {
      if ((args[0] as { request?: string } | undefined)?.request === "skip-waiting") {
        w.__pendingAtSwitch = Object.keys(localStorage).some((k) =>
          k.startsWith("postapad:pending:"),
        );
        sessionStorage.setItem("pendingAtSwitch", String(w.__pendingAtSwitch));
      }
      return (post as (...a: unknown[]) => void).apply(this, args);
    } as typeof post;
  });
  await page.getByTestId("update-badge").click();
  await expect(page.getByTestId("update-dialog")).toBeVisible();
  await download(page);
  expect(await newCacheSize(page)).toBeGreaterThan(10);
  await expect(page.getByTestId("update-reload")).toBeFocused();
  await page.getByTestId("update-reload").click();

  await expect
    .poll(() =>
      page
        .evaluate(() => (window as unknown as { __marker?: string }).__marker ?? "reloaded")
        .catch(() => "navigating"),
    )
    .toBe("reloaded");
  expect(await page.evaluate(() => sessionStorage.getItem("pendingAtSwitch"))).toBe("false");
  await expect(page.getByTestId("update-badge")).toHaveCount(0);
  // The old release cache goes once no window from before the switch is open (here: after the reload).
  await expect.poll(() => page.evaluate(async () => await caches.keys())).toEqual([NEW_CACHE]);
  await expect(page.getByTestId("sidebar")).toContainText("unsaved words");
});

test("the update button and dialog follow the UI language", async ({ page, baseURL }) => {
  await page.addInitScript(() =>
    localStorage.setItem("postapad:settings", JSON.stringify({ lang: "ko" })),
  );
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  // The first install must be done: a release found while nothing is active yet is a first install, not an update.
  await expect(page.locator(".offline-badge")).toHaveText("오프라인 사용 준비됨", {
    timeout: 20_000,
  });
  await page.reload();
  proxy.setNewRelease();
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-notes")).toContainText("최신 릴리스의 한국어 노트", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("update-get")).toHaveText("내려받기");
  await page.getByTestId("update-get").click();
  await expect(page.getByTestId("update-reload")).toHaveText("지금 다시 불러오기", {
    timeout: 30_000,
  });
  await page.getByTestId("update-close").click();
  await expect(page.getByTestId("update-badge")).toHaveText("업데이트 가능");
});

test("other windows keep the files of their release after one window applies the update", async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "worker switching across windows is verified in Chromium");
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });
  await page.reload();
  await expect(page.getByTestId("new-note")).toBeVisible();
  // A lazy chunk that only the running release has: the Korean UI strings.
  const { oldCache, lazy } = await page.evaluate(async () => {
    const names = await caches.keys();
    const keys = await (await caches.open(names[0]!)).keys();
    const hit = keys
      .map((r) => new URL(r.url).pathname)
      .find((p) => /\/assets\/ko-.*\.js$/.test(p));
    return { oldCache: names[0]!, lazy: hit ?? "" };
  });
  expect(lazy).not.toBe("");

  const other = await context.newPage();
  await other.goto(proxy.url + "/");
  await expect(other.getByTestId("new-note")).toBeVisible();

  proxy.setNewRelease({ drop: lazy });
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-row-latest")).toContainText("99.0.0", {
    timeout: 30_000,
  });
  await download(page);
  // The other window followed the download too: it offers Reload now.
  await other.getByTestId("update-badge").click();
  await expect(other.getByTestId("update-reload")).toBeVisible();
  await other.getByTestId("update-close").click();
  await page.getByTestId("update-reload").click();
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? "").catch(() => ""),
    )
    .toContain("/sw.js");
  await expect(page.getByTestId("new-note")).toBeVisible();

  // The other window still runs the previous release: its lazy chunk loads although the server no longer has it.
  const status = await other.evaluate(async (url) => (await fetch(url)).status, lazy);
  expect(status).toBe(200);
  expect(await other.evaluate(async () => await caches.keys())).toEqual(
    expect.arrayContaining([NEW_CACHE, oldCache]),
  );
  // It offers the reload, and Reload now works without a waiting worker.
  await expect(other.getByTestId("update-badge")).toBeVisible();
  await other.getByTestId("update-badge").click();
  await other.getByTestId("update-reload").click();
  await expect(other.getByTestId("update-badge")).toHaveCount(0, { timeout: 20_000 });
  await expect(other.getByTestId("new-note")).toBeVisible();

  // Every window now runs the new release: the old cache is gone.
  await expect
    .poll(() => other.evaluate(async () => (await caches.keys()).sort()))
    .toEqual([NEW_CACHE]);
  await other.close();
});

test("a release the page already runs is taken over without offering it", async ({
  page,
  baseURL,
}) => {
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });
  await page.reload();
  await expect(page.getByTestId("new-note")).toBeVisible();
  const current = await page.locator('meta[name="postapad-version"]').getAttribute("content");

  // Same version and the same files as the running page, as after a reload that fetched the new index.html while
  // the new worker still waited.
  proxy.setNewRelease({ version: current! });
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-status")).toContainText("You are on the latest version", {
    timeout: 30_000,
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        return { waiting: !!reg?.waiting, cache: await caches.has("postapad-00000000000000aa") };
      }),
    )
    .toEqual({ waiting: false, cache: true });
  // The page already runs it, so the worker finishes its files on its own (offline use), with no Download press.
  await expect.poll(() => newCacheSize(page), { timeout: 30_000 }).toBeGreaterThan(10);
  await page.getByTestId("update-close").click();
  await expect(page.getByTestId("update-badge")).toHaveCount(0);
});

test("an update that starts before it was downloaded still opens offline, from the previous release", async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "worker activation without windows is verified in Chromium",
  );
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });
  await page.reload();
  await expect(page.getByTestId("new-note")).toBeVisible();

  proxy.setNewRelease();
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-get")).toBeVisible({ timeout: 30_000 });
  expect(await newCacheSize(page)).toBe(1);

  // The last window closes without downloading: the browser starts the new worker. Then the server is gone.
  await page.close();
  await expect
    .poll(async () => {
      const sw = context.serviceWorkers().find((w) => w.url().startsWith(proxy.url));
      return sw
        ? await sw
            .evaluate(() => {
              const reg = (self as unknown as { registration: ServiceWorkerRegistration })
                .registration;
              return !reg.waiting && reg.active?.state === "activated";
            })
            .catch(() => false)
        : false;
    })
    .toBe(true);
  await proxy.close();
  open = open.filter((p) => p !== proxy);
  const next = await context.newPage();
  await next.goto(proxy.url + "/");
  await expect(next.getByTestId("new-note")).toBeVisible();
  const caches = await next.evaluate(async () => (await self.caches.keys()).length);
  expect(caches).toBeGreaterThanOrEqual(2); // the previous release's cache is still there
});

test("the dialog lists the packages an update adds, upgrades and removes, collapsed until opened", async ({
  page,
  baseURL,
}) => {
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 20_000 });
  await page.reload();
  await expect(page.getByTestId("new-note")).toBeVisible();
  // The running release's own list comes from its release.json; derive the next one from it.
  const own = (
    (await (await page.request.get(proxy.url + "/release.json")).json()) as {
      packages: string[];
    }
  ).packages;
  expect(own.length).toBeGreaterThan(10);
  const [removed, upgraded, ...rest] = own as [string, string, ...string[]];
  const upName = upgraded.slice(0, upgraded.lastIndexOf("@"));
  const upFrom = upgraded.slice(upgraded.lastIndexOf("@") + 1);
  proxy.setNewRelease({ packages: [`${upName}@999.0.0`, "zz-new-package@1.0.0", ...rest] });

  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-row-latest")).toContainText("99.0.0", { timeout: 30_000 });
  const box = page.getByTestId("update-packages");
  await expect(page.getByTestId("update-packages-summary")).toHaveText(
    "Package changes: 1 added, 1 updated, 1 removed",
  );
  await expect(box.locator("li").first()).toBeHidden(); // collapsed
  await page.getByTestId("update-packages-summary").click();
  await expect(box).toContainText(`${upName} ${upFrom} → 999.0.0`);
  await expect(box).toContainText("zz-new-package 1.0.0 (added)");
  await expect(box).toContainText(
    `${removed.slice(0, removed.lastIndexOf("@"))} ${removed.slice(removed.lastIndexOf("@") + 1)} (removed)`,
  );
  await expect(page.getByTestId("update-packages-unknown")).toHaveCount(0);
});
