// Plugin traffic goes through the net frame whose own policy lists exactly the granted origins, and the page itself
// cannot reach them. In a browser tab nothing widens that list while the page runs: a plugin that needs a server the
// user chooses is not available there (the desktop app takes such grants live). Chromium only (the routing of web
// sockets and the offline check are verified there).
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const ORIGIN = "https://live.example.com";

const PLUGIN = String.raw`
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  const keep = (key, value) => call("storage.set", { key, value });
  const code = (e) => (e && e.code) || "failed";
  let sock = 0;
  const run = {
    async fetch() {
      try {
        const r = await call("net.fetch", { url: "${ORIGIN}/x" });
        await keep("fetch", { status: r.status, text: new TextDecoder().decode(r.body) });
      } catch (e) { await keep("fetch", { error: code(e) }); }
    },
    async socket() {
      try { sock = (await call("net.socket.open", { url: "wss://live.example.com/ws" })).socket; await keep("socket", "opening"); }
      catch (e) { await keep("socket", code(e)); }
    },
    async send() { await call("net.socket.send", { socket: sock, data: "ping" }); },
  };
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.event === "string") {
      if (d.event === "net.socket.opened") keep("socket", "open");
      else if (d.event === "net.socket.message") keep("message", d.data.data);
      else if (d.event === "net.socket.closed") keep("closed", d.data.code);
      return;
    }
    if (d && typeof d.method === "string") {
      if (d.method === "ping") port.postMessage({ id: d.id, result: {} });
      else if (d.method === "command.run" && run[d.params.id]) {
        run[d.params.id]().then(
          () => port.postMessage({ id: d.id, result: {} }),
          () => port.postMessage({ id: d.id, error: { code: "failed" } }));
      } else port.postMessage({ id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  await call("plugin.hello", { api: "1.1" });
}
`;

interface Hook {
  install(source: string, o: Record<string, unknown>): Promise<string>;
  enable(id: string): Promise<string>;
  status(id: string): Promise<string>;
  data(id: string, key: string): Promise<unknown>;
  runCommand(id: string, local: string): Promise<void>;
}
type W = { __postapadPlugins: Hook };

const ready = async (page: Page): Promise<void> => {
  await page.goto("/");
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!(window as unknown as Partial<W>).__postapadPlugins);
};
const run = (page: Page, id: string, command: string) =>
  page.evaluate(
    ([i, c]) => (window as unknown as W).__postapadPlugins.runCommand(i!, c!),
    [id, command],
  );
const data = (page: Page, id: string, key: string) =>
  page.evaluate(([i, k]) => (window as unknown as W).__postapadPlugins.data(i!, k!), [id, key]);

/** Installs and enables the plugin, then reloads: in a browser tab a plugin's origins start with the page. */
async function install(page: Page): Promise<string> {
  const id = await installOnly(page);
  await page.reload();
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!(window as unknown as Partial<W>).__postapadPlugins);
  await waitActive(page, id);
  return id;
}

/** Installs and enables it in this page, without a reload. */
async function installOnly(page: Page): Promise<string> {
  const id = await page.evaluate(
    ([src, origin]) =>
      (window as unknown as W).__postapadPlugins.install(src!, {
        api: "1.1",
        command: ["fetch", "socket", "send"],
        net: [origin!],
        permissions: ["net"],
      }),
    [PLUGIN, ORIGIN],
  );
  expect(await page.evaluate((i) => (window as unknown as W).__postapadPlugins.enable(i), id)).toBe(
    "ok",
  );
  await waitActive(page, id);
  return id;
}
const waitActive = (page: Page, id: string) =>
  expect
    .poll(() => page.evaluate((i) => (window as unknown as W).__postapadPlugins.status(i), id))
    .toBe("active");

/** The fake server: every fetch answers "live", every socket says hello and echoes. */
async function fakeServer(context: BrowserContext, requests: string[] = []): Promise<void> {
  await context.route(`${ORIGIN}/**`, (route) => {
    requests.push(route.request().url());
    return route.fulfill({
      status: 200,
      headers: { "access-control-allow-origin": "*", "content-type": "text/plain" },
      body: "live",
    });
  });
  await context.routeWebSocket("wss://live.example.com/ws", (ws) => {
    ws.send("hello");
    ws.onMessage((m) => ws.send(`echo ${String(m)}`));
  });
}

const netFrames = (page: Page) => page.frames().filter((f) => f.url().endsWith("/plugin-net.html"));

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("a manifest origin works: fetch and socket, through a net frame that lists only it", async ({
  page,
  context,
}) => {
  await fakeServer(context);
  await ready(page);
  const id = await install(page);
  await run(page, id, "fetch");
  expect(await data(page, id, "fetch")).toEqual({ status: 200, text: "live" });
  await run(page, id, "socket");
  await expect.poll(() => data(page, id, "socket")).toBe("open");
  await expect.poll(() => data(page, id, "message")).toBe("hello");
  await run(page, id, "send");
  await expect.poll(() => data(page, id, "message")).toBe("echo ping");
  // The frame's own policy lists exactly the granted origin (and its socket form).
  const [frame] = netFrames(page);
  const lock = await frame!.evaluate(() =>
    Array.from(document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')).map((m) =>
      m.getAttribute("content"),
    ),
  );
  expect(lock.some((c) => c === `connect-src ${ORIGIN} wss://live.example.com`)).toBe(true);
});

test("the page itself cannot reach a granted plugin origin", async ({
  page,
  context,
  allowProblems,
}) => {
  const problems = allowProblems();
  const requests: string[] = [];
  await fakeServer(context, requests);
  await ready(page);
  const id = await install(page);
  await run(page, id, "fetch");
  const outcome = await page.evaluate(
    (u) =>
      fetch(u).then(
        () => "reached",
        () => "blocked",
      ),
    `${ORIGIN}/page`,
  );
  expect(outcome).toBe("blocked");
  expect(requests.some((u) => u.endsWith("/page"))).toBe(false);
  // The report of the violation reaches the test a moment after the fetch fails.
  await expect.poll(() => problems.csp.some((v) => v.startsWith("connect-src"))).toBe(true);
});

test("a plugin enabled while the page is open cannot reach the network until a reload", async ({
  page,
  context,
}) => {
  const requests: string[] = [];
  await fakeServer(context, requests);
  await ready(page);
  const id = await installOnly(page);
  await waitActive(page, id);
  await run(page, id, "fetch");
  expect(await data(page, id, "fetch")).toEqual({ error: "unavailable" });
  expect(requests).toEqual([]);
  expect(netFrames(page)).toHaveLength(0);
  await page.reload();
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!(window as unknown as Partial<W>).__postapadPlugins);
  await waitActive(page, id);
  await run(page, id, "fetch");
  expect(await data(page, id, "fetch")).toEqual({ status: 200, text: "live" });
});

test("a plugin that needs a server the user chooses is not available in the browser", async ({
  page,
}) => {
  await ready(page);
  const id = await page.evaluate(
    (src) =>
      (window as unknown as W).__postapadPlugins.install(src, {
        api: "1.1",
        command: ["fetch"],
        netUser: [{ id: "host", label: "Live host" }],
        permissions: ["net"],
      }),
    PLUGIN,
  );
  expect(await page.evaluate((i) => (window as unknown as W).__postapadPlugins.enable(i), id)).toBe(
    "unavailable",
  );
  expect(
    await page.evaluate((i) => (window as unknown as W).__postapadPlugins.status(i), id),
  ).not.toBe("active");
  expect(netFrames(page)).toHaveLength(0);
});

test("safe mode refuses the net page path in a frame", async ({ page, allowProblems }) => {
  const problems = allowProblems();
  await page.goto("/?safe-mode");
  await page.getByTestId("menu-help").waitFor();
  const marker = await page.evaluate(
    () =>
      new Promise<string | null>((resolve) => {
        document.addEventListener(
          "securitypolicyviolation",
          () => {
            try {
              resolve(f.contentDocument?.documentElement.dataset.postapad ?? null);
            } catch {
              resolve(null);
            }
          },
          { once: true },
        );
        const f = document.createElement("iframe");
        f.hidden = true;
        f.src = "/plugin-net.html";
        document.body.append(f);
      }),
  );
  expect(marker).not.toBe("net-frame");
  expect(problems.csp.some((v) => v.startsWith("frame-src"))).toBe(true);
});

test("offline, the net page path never serves the app shell", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.locator(".offline-badge")).toHaveText("Ready offline", { timeout: 30_000 });
  await page.reload();
  await page.getByTestId("menu-help").waitFor();
  await context.setOffline(true);
  try {
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.goto("/plugin-net.html");
    const kind = await page.evaluate(() => document.documentElement.dataset.postapad);
    expect(kind).toBe("net-frame");
    expect(await page.locator("#root, #app").count()).toBe(0);
  } finally {
    await context.setOffline(false);
  }
});
