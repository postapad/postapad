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
async function startProxy(upstream: string): Promise<{
  url: string;
  setNewRelease: () => void;
  close: () => Promise<void>;
}> {
  let newRelease = false;
  const server = createServer((req, res) => {
    void (async () => {
      const r = await fetch(upstream + (req.url ?? "/"), {
        headers: { "cache-control": "no-cache" },
      });
      let body: Buffer | string = Buffer.from(await r.arrayBuffer());
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k))
          headers[k] = v;
      });
      if (newRelease && req.url === "/sw.js") {
        const text = body
          .toString("utf8")
          .replace(
            /const CACHE_NAME = "postapad-[0-9a-f]{16}";/,
            `const CACHE_NAME = "${NEW_CACHE}";`,
          );
        const prelude =
          `const __f = self.fetch.bind(self);
` +
          `self.fetch = (r, ...a) => new Request(r).url.endsWith("/release.json")
` +
          `  ? Promise.resolve(new Response(${JSON.stringify(JSON.stringify(FAKE_RELEASE))}, { headers: { "content-type": "application/json" } }))
` +
          `  : __f(r, ...a);
`;
        body = prelude + text;
      }
      res.writeHead(r.status, headers);
      res.end(body);
    })().catch(() => {
      res.writeHead(502);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://localhost:${port}`,
    setNewRelease: () => {
      newRelease = true;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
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

test("a waiting release shows the update dialog and Reload now saves first, then switches and reloads", async ({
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
  await expect(page.getByTestId("update-status")).toContainText(`latest version (${current})`);
  await page.getByRole("button", { name: "Close" }).click();

  proxy.setNewRelease();
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-versions")).toHaveText(`Version ${current} → 99.0.0`, {
    timeout: 30_000,
  });
  const notes = page.getByTestId("update-notes");
  await expect(notes).toContainText("English notes for the newest release");
  await expect(notes).toContainText("English notes for the middle release");
  await expect(notes).not.toContainText("Ancient release");
  await page.getByRole("button", { name: "Later" }).click();
  await expect(page.getByTestId("update-dialog")).not.toBeVisible();
  await expect(page.getByTestId("update-badge")).toBeVisible(); // still offered, nothing reloaded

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
  const cacheNames = await page.evaluate(async () => await caches.keys());
  expect(cacheNames).toEqual([NEW_CACHE]);
  await expect(page.getByTestId("sidebar")).toContainText("unsaved words");
});

test("the update button and dialog follow the UI language", async ({ page, baseURL }) => {
  await page.addInitScript(() =>
    localStorage.setItem("postapad:settings", JSON.stringify({ lang: "ko" })),
  );
  const proxy = await openProxy(baseURL!);
  await page.goto(proxy.url + "/");
  await expect(page.locator(".offline-badge")).toBeVisible({ timeout: 20_000 });
  await page.reload();
  proxy.setNewRelease();
  await page.getByTestId("menu-help").click();
  await page.getByTestId("cmd-help.checkUpdates").click();
  await expect(page.getByTestId("update-notes")).toContainText("최신 릴리스의 한국어 노트", {
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "나중에" }).click();
  await expect(page.getByTestId("update-badge")).toHaveText("업데이트 가능");
});
