// Plugins in the desktop app: `--safe-mode`, the plugin frame staying on its srcdoc document, the network grant that
// main admits for the main window only, and packages downloaded from a URL by main after the user's yes.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test, type Desktop } from "./support/desktop";

/** A plugin that answers `ping` and, on its command, runs `ACTION` and stores what came of it as `result`. */
const plugin = (action: string) => String.raw`
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  const action = async () => { ${action} };
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") {
      if (d.method === "ping") port.postMessage({ id: d.id, result: {} });
      else if (d.method === "command.run" && d.params.id === "probe") {
        action()
          .then((value) => value, (e) => ({ error: (e && e.code) || String(e) }))
          .then((value) => call("storage.set", { key: "result", value }))
          .then(() => port.postMessage({ id: d.id, result: {} }));
      } else port.postMessage({ id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  await call("plugin.hello", { api: "1.0" });
}
`;

interface PluginsHook {
  running(): boolean;
  install(
    source: string,
    o?: { command?: string; permissions?: string[]; net?: string[] },
  ): Promise<string>;
  enable(id: string): Promise<string>;
  status(id: string): Promise<string>;
  data(id: string, key: string): Promise<unknown>;
  runCommand(id: string, local: string): Promise<void>;
}
declare global {
  interface Window {
    __postapadPlugins?: PluginsHook;
  }
}

/** The part of the desktop bridge these tests call (cast in the page; types only). */
interface DesktopWindow {
  postapadDesktop: {
    plugins: {
      downloadFromUrl(
        url: string,
      ): Promise<{ ok: true; bytes: Uint8Array; name: string } | { ok: false; error: string }>;
    };
  };
}

async function pluginsHook(page: Page): Promise<void> {
  await page.waitForFunction(() => !!window.__postapadPlugins, undefined, { timeout: 30_000 });
}

/** Installs and enables a probe plugin; resolves its id once it runs. */
async function installProbe(
  page: Page,
  action: string,
  o: { net?: string[] } = {},
): Promise<string> {
  await pluginsHook(page);
  await expect.poll(() => page.evaluate(() => window.__postapadPlugins!.running())).toBe(true);
  const id = await page.evaluate(
    ([src, net]) =>
      window.__postapadPlugins!.install(src!, {
        command: "probe",
        permissions: net ? ["net"] : [],
        ...(net ? { net: JSON.parse(net) as string[] } : {}),
      }),
    [plugin(action), o.net ? JSON.stringify(o.net) : ""] as const,
  );
  expect(await page.evaluate((i) => window.__postapadPlugins!.enable(i), id)).toBe("ok");
  await expect
    .poll(() => page.evaluate((i) => window.__postapadPlugins!.status(i), id))
    .toBe("active");
  return id;
}

async function runProbe(page: Page, id: string): Promise<unknown> {
  await page.evaluate((i) => window.__postapadPlugins!.runCommand(i, "probe"), id);
  return page.evaluate((i) => window.__postapadPlugins!.data(i, "result"), id);
}

/** Records of main's log (userData/logs/main.log). */
function mainLog(d: Desktop): { event: string; [k: string]: unknown }[] {
  const file = join(d.userData, "logs", "main.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { event: string });
}

/** Drops the fixture's records that this test caused on purpose (requests to its own loopback server, a CSP report). */
function forgive(d: Desktop, test: (problem: string) => boolean): void {
  const keep = d.problems.filter((p) => !test(p));
  d.problems.splice(0, d.problems.length, ...keep);
}

/** A loopback http server; `hits` lists the paths it was asked for. */
async function loopback(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${String(port)}`, hits };
}

test.describe("safe mode from the command line", () => {
  test.use({ extraArgs: ["--safe-mode"] });

  test("--safe-mode starts with plugins off; Restart normally leaves it", async ({
    desktop: d,
  }) => {
    expect(new URL(d.page.url()).searchParams.get("safe-mode")).toBe("1");
    await expect(d.page.getByTestId("plugins-safe-banner")).toBeVisible();
    await pluginsHook(d.page);
    expect(await d.page.evaluate(() => window.__postapadPlugins!.running())).toBe(false);
    await expect(d.page.locator("iframe.plugin-frame")).toHaveCount(0);

    await d.page.getByTestId("plugins-safe-banner").getByRole("button").click();
    await d.page.waitForURL((u) => !u.searchParams.has("safe-mode"));
    await expect(d.page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    await expect(d.page.getByTestId("plugins-safe-banner")).toHaveCount(0);
    await pluginsHook(d.page);
    await expect.poll(() => d.page.evaluate(() => window.__postapadPlugins!.running())).toBe(true);
  });
});

test("a plugin frame stays on its srcdoc document; main refuses other frame navigations", async ({
  desktop: d,
}) => {
  const frameUrls = () =>
    d.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().flatMap((w) =>
        w.webContents.mainFrame.framesInSubtree
          .filter((f) => f !== w.webContents.mainFrame)
          .map((f) => f.url),
      ),
    );
  // Second run: about:blank, which the page's frame-src is not expected to govern (unverified), so main's guard is what
  // stands in the way. Third run: an app page, which the page's CSP and main's guard both refuse.
  const id = await installProbe(
    d.page,
    `globalThis.runs = (globalThis.runs || 0) + 1;
     if (globalThis.runs > 1) location.href = globalThis.runs === 2 ? "about:blank" : "app://postapad/";
     return "sent " + globalThis.runs;`,
  );
  // A plugin starts on first use, so its frame exists only after the first command ran (which navigates nowhere).
  expect(await runProbe(d.page, id)).toBe("sent 1");
  await expect.poll(frameUrls).toEqual(["about:srcdoc"]);
  await d.page.evaluate((i) => window.__postapadPlugins!.runCommand(i, "probe"), id);
  // Electron may not report an about:blank frame navigation to main at all; the page then sees the frame load a second
  // time, removes it at once and stops the plugin, which also keeps the plugin off any other document.
  const blockedBy = async (): Promise<string> =>
    mainLog(d).some((r) => r.event === "navigation-blocked" && r.frame === true)
      ? "main"
      : d.problems.some((p) => p.startsWith("csp: frame-src") && p.includes("about"))
        ? "csp"
        : (await d.page.evaluate((i) => window.__postapadPlugins!.status(i), id)) === "stopped"
          ? "page"
          : "none";
  await expect.poll(blockedBy).not.toBe("none");
  test.info().annotations.push({ type: "about:blank blocked by", description: await blockedBy() });
  expect(await frameUrls()).not.toContain("about:blank");
  // Refused by main, the navigation never started: the plugin keeps running on its srcdoc document.
  if ((await blockedBy()) === "main") {
    expect(await frameUrls()).toEqual(["about:srcdoc"]);
    expect(await d.page.evaluate((i) => window.__postapadPlugins!.status(i), id)).toBe("active");
  }

  // The plugin may be stopped while it answers (an error page counts as a second load), so the answer is not awaited.
  await d.page
    .evaluate((i) => window.__postapadPlugins!.runCommand(i, "probe"), id)
    .catch(() => undefined);
  await expect
    .poll(async () => (await frameUrls()).some((u) => u.startsWith("app:")), { timeout: 5_000 })
    .toBe(false);
  forgive(d, (p) => p.startsWith("csp: frame-src"));
});

test("a plugin frame that navigates itself to about:blank is removed and its plugin stopped", async ({
  desktop: d,
}) => {
  const frameUrls = () =>
    d.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().flatMap((w) =>
        w.webContents.mainFrame.framesInSubtree
          .filter((f) => f !== w.webContents.mainFrame)
          .map((f) => f.url),
      ),
    );
  // Main does not see a frame's move to about:blank (it keeps the frame's opaque origin and sandbox), so the page's own
  // guard is what ends it: any second load of a plugin frame removes the frame and stops the plugin.
  const id = await installProbe(
    d.page,
    `globalThis.runs = (globalThis.runs || 0) + 1;
     if (globalThis.runs > 1) location.href = "about:blank";
     return "sent " + globalThis.runs;`,
  );
  expect(await runProbe(d.page, id)).toBe("sent 1");
  await expect.poll(frameUrls).toEqual(["about:srcdoc"]);
  await d.page
    .evaluate((i) => window.__postapadPlugins!.runCommand(i, "probe"), id)
    .catch(() => undefined);
  await expect
    .poll(() => d.page.evaluate((i) => window.__postapadPlugins!.status(i), id))
    .toBe("stopped");
  expect(await frameUrls()).not.toContain("about:blank");
  expect(await frameUrls()).toEqual([]);
  forgive(d, (p) => p.startsWith("csp: frame-src"));
});

// TEMP-DIAG: evidence for a net frame that stays unavailable on CI.
async function diagnoseNetFrame(d: Desktop): Promise<void> {
  const out: Record<string, unknown> = { problems: d.problems };
  try {
    const dir = join(d.userData, "logs");
    out.mainLog = readFileSync(join(dir, "main.log"), "utf8").split("\n").slice(-60);
  } catch (e) {
    out.mainLog = String(e);
  }
  try {
    out.confirm = readFileSync(join(d.userData, "test-confirm.jsonl"), "utf8");
  } catch (e) {
    out.confirm = String(e);
  }
  out.frames = await d.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().flatMap((w) =>
      w.webContents.mainFrame.framesInSubtree.map((f) => f.url),
    ),
  );
  out.page = await d.page.evaluate(async () => {
    const r: Record<string, unknown> = {};
    r.iframes = [...document.querySelectorAll("iframe")].map((f) => f.dataset.postapad ?? f.src);
    try {
      const res = await fetch("/plugin-net.html");
      r.fetchNet = {
        status: res.status,
        csp: res.headers.get("content-security-policy"),
        body: (await res.text()).slice(0, 200),
      };
    } catch (e) {
      r.fetchNet = String(e);
    }
    r.pageCsp = [...document.querySelectorAll("meta[http-equiv]")].map(
      (m) => (m as HTMLMetaElement).content,
    );
    r.manual = await new Promise((resolve) => {
      const f = document.createElement("iframe");
      f.hidden = true;
      f.src = location.origin + "/plugin-net.html";
      f.addEventListener("load", () => {
        try {
          const w = f.contentWindow!;
          resolve({
            loaded: true,
            origin: w.origin,
            marker: w.document.documentElement.dataset.postapad,
            path: w.location.pathname,
          });
        } catch (e) {
          resolve({ loaded: true, err: String(e) });
        }
      });
      f.addEventListener("error", () => resolve("error event"));
      document.body.append(f);
    });
    return r;
  });
  console.log("NETDIAG " + JSON.stringify(out));
}

test.describe("a granted plugin origin, live", () => {
  // The test confirm answers main's own question about the new origin (the OS dialog in a real run).
  test.use({ extraEnv: { POSTAPAD_TEST_CONFIRM: "ok" } });

  test("is reachable at once through the net frame only, from the main window only", async ({
    desktop: d,
  }) => {
    const srv = await loopback((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
      res.end("hello from the plugin host");
    });
    try {
      const target = `${srv.origin}/hello`;
      const id = await installProbe(
        d.page,
        `const r = await call("net.fetch", { url: ${JSON.stringify(target)} });
         return { status: r.status, body: new TextDecoder().decode(r.body) };`,
        { net: [srv.origin] },
      );
      // The plugin was enabled after the page loaded: main asked (the test confirm says yes) and admits the origin for
      // the net frame; no reload is needed.
      try {
        await expect
          .poll(() => runProbe(d.page, id), { timeout: 30_000 })
          .toEqual({ status: 200, body: "hello from the plugin host" });
      } catch (e) {
        await diagnoseNetFrame(d);
        throw e;
      }
      expect(srv.hits).toContain("/hello");
      const asked = readFileSync(join(d.userData, "test-confirm.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; origin?: string; kind?: string });
      expect(asked).toContainEqual({ type: "plugin-net", origin: srv.origin, kind: "enable" });

      // The request came from the hidden net frame (a child of the page), not from the page itself.
      const frameUrls = await d.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().flatMap((w) =>
          w.webContents.mainFrame.framesInSubtree.map((f) => f.url),
        ),
      );
      expect(frameUrls.some((u) => u.endsWith("/plugin-net.html"))).toBe(true);
      // The page's own fetch to the same origin is cancelled (main admits the net frame only) and blocked by its policy.
      const before = srv.hits.length;
      const own = await d.page.evaluate(
        (u) =>
          fetch(u, { credentials: "omit" }).then(
            () => "reached",
            () => "refused",
          ),
        `${srv.origin}/from-the-page`,
      );
      expect(own).toBe("refused");
      expect(srv.hits.length).toBe(before);

      // Another window of the app may admit the origin in its own policy, but main takes the plugin declaration from
      // the main window only: that window's request is cancelled before it leaves the machine.
      const opened = d.app.waitForEvent("window");
      await d.page.evaluate(() => {
        window.open("/?view=pane&pane=groups", "_blank", "width=400,height=600");
      });
      const second = await opened;
      await second.waitForLoadState("load");
      const declared = await second.evaluate(async (origin) => {
        const w = window as unknown as {
          postapadDesktop: { plugins: { declareNet(o: string[]): Promise<void> } };
        };
        try {
          await w.postapadDesktop.plugins.declareNet([origin]);
          return "accepted";
        } catch (e) {
          return String(e);
        }
      }, srv.origin);
      expect(declared).toContain("not-main-window");
      const outcome = await second.evaluate(async (url) => {
        try {
          await fetch(url, { credentials: "omit" });
          return "reached";
        } catch {
          return "refused";
        }
      }, `${srv.origin}/from-another-window`);
      expect(outcome).toBe("refused");
      expect(srv.hits).not.toContain("/from-another-window");
      await second.close();
    } finally {
      srv.server.close();
      forgive(d, (p) => p.includes(srv.origin));
    }
  });
});

test.describe("plugin packages from a URL", () => {
  test.use({ extraEnv: { POSTAPAD_TEST_CONFIRM: "ok" } });

  test("main asks, then returns the exact bytes; refuses non-https and oversized packages", async ({
    desktop: d,
  }) => {
    const pkg = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
    const big = 11 * 1024 * 1024 + 1;
    const srv = await loopback((req, res) => {
      if (req.url === "/d/probe-1.0.0.postapad-plugin") {
        res.writeHead(302, { location: "/storage/abc" });
        res.end();
      } else if (req.url === "/storage/abc") {
        res.writeHead(200, { "content-type": "application/zip", "set-cookie": "a=b" });
        res.end(pkg);
      } else if (req.url === "/big") {
        res.writeHead(200, { "content-type": "application/zip" });
        res.end(Buffer.alloc(big));
      } else if (req.url === "/to-http") {
        res.writeHead(302, { location: "http://example.com/p" });
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const download = (url: string) =>
        d.page.evaluate(async (u) => {
          const r = await (
            window as unknown as DesktopWindow
          ).postapadDesktop.plugins.downloadFromUrl(u);
          return r.ok ? { ok: true, name: r.name, bytes: Array.from(r.bytes) } : r;
        }, url);

      const ok = await download(`${srv.origin}/d/probe-1.0.0.postapad-plugin`);
      expect(ok).toEqual({ ok: true, name: "probe-1.0.0.postapad-plugin", bytes: Array.from(pkg) });
      expect(srv.hits).toEqual(["/d/probe-1.0.0.postapad-plugin", "/storage/abc"]);
      const asked = readFileSync(join(d.userData, "test-confirm.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; origin?: string });
      expect(asked).toEqual([{ type: "plugin-download", origin: srv.origin }]);

      expect(await download("http://example.com/p")).toEqual({ ok: false, error: "invalid-url" });
      expect(await download(`${srv.origin}/big`)).toEqual({ ok: false, error: "too-large" });
      expect(await download(`${srv.origin}/to-http`)).toEqual({ ok: false, error: "http" });
      expect(await download(`${srv.origin}/missing`)).toEqual({ ok: false, error: "http" });
      // Main's own fetch: nothing of it is a request of the page, and it carries no cookie.
      expect(d.problems.filter((p) => p.startsWith("request:"))).toEqual([]);
    } finally {
      srv.server.close();
    }
  });
});

test.describe("plugin packages from a URL, declined", () => {
  test.use({ extraEnv: { POSTAPAD_TEST_CONFIRM: "cancel" } });

  test("a no in main's question downloads nothing", async ({ desktop: d }) => {
    const srv = await loopback((_req, res) => {
      res.writeHead(200);
      res.end("x");
    });
    try {
      const res = await d.page.evaluate(
        (u) => (window as unknown as DesktopWindow).postapadDesktop.plugins.downloadFromUrl(u),
        `${srv.origin}/p.postapad-plugin`,
      );
      expect(res).toEqual({ ok: false, error: "cancelled" });
      expect(srv.hits).toEqual([]);
    } finally {
      srv.server.close();
    }
  });
});
