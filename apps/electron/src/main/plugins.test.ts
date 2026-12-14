// Plugin support in main: the safe-mode start address, the network declaration and filter rule, and package downloads
// (URL rule, the user's yes first, redirects, size cap, time limit) against a fake fetch.
import { describe, expect, it, vi } from "vitest";
import {
  createPluginNet,
  downloadPackage,
  downloadQuestion,
  frameKeyOf,
  frameParentKeyOf,
  isNetFrameUrl,
  netQuestion,
  validateNetRequest,
  MAX_PACKAGE_BYTES,
  MAX_REDIRECTS,
  packageName,
  startUrl,
  validateDownloadUrl,
  validateNetOrigins,
  type DownloadFetch,
} from "./plugins";

const APP = "app://postapad/";

describe("startUrl", () => {
  it("opens the web app's safe-mode address when the flag is given", () => {
    expect(startUrl(APP, ["Postapad.exe"])).toBe(APP);
    expect(startUrl(APP, ["Postapad.exe", "C:\\notes\\a.md"])).toBe(APP);
    expect(startUrl(APP, ["Postapad.exe", "--safe-mode"])).toBe("app://postapad/?safe-mode=1");
    expect(startUrl(APP, ["electron.exe", ".", "--safe-mode"])).toBe("app://postapad/?safe-mode=1");
  });
  it("ignores look-alikes and the executable itself", () => {
    expect(startUrl(APP, ["--safe-mode"])).toBe(APP);
    expect(startUrl(APP, ["x", "--safe-mode=0"])).toBe(APP);
    expect(startUrl(APP, ["x", "--Safe-Mode"])).toBe(APP);
    expect(startUrl(APP, ["x", "safe-mode"])).toBe(APP);
  });
});

describe("frameKeyOf", () => {
  it("is the process and routing id, or null", () => {
    expect(frameKeyOf({ processId: 3, routingId: 9 })).toBe("3:9");
    expect(frameKeyOf(null)).toBeNull();
    expect(frameKeyOf(undefined)).toBeNull();
    expect(frameKeyOf({ processId: "3", routingId: 9 })).toBeNull();
    const gone = {
      get processId(): number {
        throw new Error("Render frame was disposed");
      },
    };
    expect(frameKeyOf(gone)).toBeNull();
  });
});

describe("validateNetOrigins", () => {
  it("takes plugin network origins, written as URL.origin writes them", () => {
    expect(validateNetOrigins([])).toEqual([]);
    expect(
      validateNetOrigins(["https://a.example", "https://a.example:443", "http://127.0.0.1:8080"]),
    ).toEqual(["https://a.example", "http://127.0.0.1:8080"]);
    expect(validateNetOrigins(["http://localhost:3000"])).toEqual(["http://localhost:3000"]);
  });
  it("refuses anything else", () => {
    for (const v of [
      null,
      "https://a.example",
      [1],
      ["https://a.example/"],
      ["https://a.example/x"],
      ["http://a.example"],
      ["https://A.example"],
      ["https://*.example"],
      ["https://user@a.example"],
      ["ftp://a.example"],
      ["https://localhost.evil.example:1/x"],
      Array.from({ length: 101 }, (_, i) => `https://a${String(i)}.example`),
    ])
      expect(validateNetOrigins(v), JSON.stringify(v)).toBeNull();
  });
});

describe("createPluginNet", () => {
  const W = 7;
  const TOP = "1:1";
  const NET = "1:5";
  const NETURL = "app://postapad/plugin-net.html";
  const req = (
    url: string,
    o: {
      frame?: string | null;
      parent?: string | null;
      frameUrl?: string | null;
      type?: string;
      wc?: number;
    } = {},
  ) => ({
    url,
    resourceType: o.type ?? "xhr",
    webContentsId: "wc" in o ? o.wc : W,
    frame: o.frame === undefined ? NET : o.frame,
    parent: o.parent === undefined ? TOP : o.parent,
    frameUrl: o.frameUrl === undefined ? NETURL : o.frameUrl,
  });
  const declared = (origins: string[] = ["https://a.example"]) => {
    const net = createPluginNet();
    net.pageStarted(W, TOP);
    net.declare(W, TOP, true, origins);
    return net;
  };

  it("admits nothing before a declaration", () => {
    const net = createPluginNet();
    expect(net.admits(req("https://a.example/"))).toBe(false);
    net.pageStarted(W, TOP);
    expect(net.admits(req("https://a.example/"))).toBe(false);
  });

  it("admits the declared origins for the net frame's fetches and sockets only", () => {
    const net = declared(["https://a.example", "http://127.0.0.1:8080"]);
    expect(net.admits(req("https://a.example/api?q=1"))).toBe(true);
    expect(net.admits(req("https://a.example:443/api"))).toBe(true);
    expect(net.admits(req("http://127.0.0.1:8080/x", { type: "other" }))).toBe(true);
    expect(net.admits(req("http://127.0.0.1:8081/x"))).toBe(false);
    expect(net.admits(req("http://a.example/"))).toBe(false);
    expect(net.admits(req("https://b.a.example/"))).toBe(false);
    expect(net.admits(req("https://user:pw@a.example/"))).toBe(false);
    expect(net.admits(req("wss://a.example/live?x=1", { type: "webSocket" }))).toBe(true);
    expect(net.admits(req("ws://127.0.0.1:8080/s", { type: "webSocket" }))).toBe(true);
    expect(net.admits(req("ws://a.example/", { type: "webSocket" }))).toBe(false);
    expect(net.admits(req("wss://b.example/", { type: "webSocket" }))).toBe(false);
    expect(net.admits(req("ws://127.0.0.1:9/", { type: "webSocket" }))).toBe(false);
    expect(net.admits(req("wss://u:p@a.example/", { type: "webSocket" }))).toBe(false);
    expect(net.admits(req("wss://a.example/"))).toBe(false); // not a socket request type
    for (const type of [
      "mainFrame",
      "subFrame",
      "script",
      "image",
      "stylesheet",
      "font",
      "media",
      "ping",
    ])
      expect(net.admits(req("https://a.example/", { type })), type).toBe(false);
  });

  it("refuses the page's own (top-frame) requests and any frame but the net frame", () => {
    const net = declared();
    // The page itself: no parent, its own document.
    expect(net.admits(req("https://a.example/", { frame: TOP, parent: null, frameUrl: APP }))).toBe(
      false,
    );
    // A plugin frame, an embed frame, another app file, a query on the net path, another origin's net path.
    expect(net.admits(req("https://a.example/", { frameUrl: "about:srcdoc" }))).toBe(false);
    expect(
      net.admits(
        req("https://a.example/", { frameUrl: "https://www.youtube-nocookie.com/embed/x" }),
      ),
    ).toBe(false);
    expect(net.admits(req("https://a.example/", { frameUrl: "app://postapad/index.html" }))).toBe(
      false,
    );
    expect(net.admits(req("https://a.example/", { frameUrl: `${NETURL}?x=1` }))).toBe(false);
    expect(
      net.admits(req("https://a.example/", { frameUrl: "https://postapad/plugin-net.html" })),
    ).toBe(false);
    // A child of another frame than the declaring top frame.
    expect(net.admits(req("https://a.example/", { parent: "1:2" }))).toBe(false);
    expect(net.admits(req("https://a.example/", { parent: null }))).toBe(false);
    expect(net.admits(req("https://a.example/", { frame: null }))).toBe(false);
    expect(net.admits(req("https://a.example/", { frameUrl: null }))).toBe(false);
    expect(net.admits(req("https://a.example/", { wc: undefined }))).toBe(false);
    expect(net.admits(req("https://a.example/", { wc: 8 }))).toBe(false);
  });

  it("takes one declaration per page, from the main window's booted frame", () => {
    const net = createPluginNet();
    expect(net.declare(W, TOP, true, [])).toBe("not-started");
    net.pageStarted(W, TOP);
    expect(net.declare(W, "1:2", true, [])).toBe("not-started");
    expect(net.declare(W, null, true, [])).toBe("not-started");
    expect(net.declare(W, TOP, false, [])).toBe("not-main-window");
    expect(net.declare(W, TOP, true, ["http://a.example"])).toBe("invalid");
    expect(net.declare(W, TOP, true, ["https://a.example"])).toBe("ok");
    expect(net.declare(W, TOP, true, ["https://b.example"])).toBe("already-declared");
    expect(net.admits(req("https://b.example/"))).toBe(false);
  });

  it("grants one origin after the declaration, for the booted frame of the main window", () => {
    const net = createPluginNet();
    net.pageStarted(W, TOP);
    expect(net.grant(W, TOP, true, "https://b.example")).toBe("not-started"); // no declaration yet
    net.declare(W, TOP, true, ["https://a.example"]);
    expect(net.admits(req("https://b.example/"))).toBe(false);
    expect(net.grant(W, "1:2", true, "https://b.example")).toBe("not-started");
    expect(net.grant(W, null, true, "https://b.example")).toBe("not-started");
    expect(net.grant(W, TOP, false, "https://b.example")).toBe("not-main-window");
    expect(net.grant(W, TOP, true, "http://b.example")).toBe("invalid");
    expect(net.grant(W, TOP, true, "https://b.example/path")).toBe("invalid");
    expect(net.admits(req("https://b.example/"))).toBe(false);
    expect(net.grant(W, TOP, true, "https://b.example")).toBe("ok");
    expect(net.admits(req("https://b.example/"))).toBe(true);
    expect(net.admits(req("https://a.example/"))).toBe(true);
    expect(net.admits(req("wss://b.example/", { type: "webSocket" }))).toBe(true);
    // A new page forgets the grant.
    net.pageStarted(W, "2:1");
    expect(net.admits(req("https://b.example/", { parent: "2:1" }))).toBe(false);
  });

  it("narrows to a subset and never adds", () => {
    const net = declared(["https://a.example", "https://b.example"]);
    expect(net.narrow(W, TOP, false, [])).toBe("not-main-window");
    expect(net.narrow(W, "1:2", true, [])).toBe("not-started");
    expect(net.narrow(W, TOP, true, ["http://x.example"])).toBe("invalid");
    expect(net.narrow(W, TOP, true, ["https://b.example", "https://c.example"])).toBe("ok");
    expect(net.admits(req("https://a.example/"))).toBe(false);
    expect(net.admits(req("https://b.example/"))).toBe(true);
    expect(net.admits(req("https://c.example/"))).toBe(false);
    expect(net.narrow(W, TOP, true, [])).toBe("ok");
    expect(net.admits(req("https://b.example/"))).toBe(false);
    // Narrowing before any declaration is refused.
    const fresh = createPluginNet();
    fresh.pageStarted(W, TOP);
    expect(fresh.narrow(W, TOP, true, [])).toBe("not-started");
  });

  it("drops the declaration with the next page, an untrusted boot, or the window", () => {
    const net = declared();
    net.pageStarted(W, "2:1"); // a new document (after a process swap: another frame)
    expect(net.admits(req("https://a.example/"))).toBe(false);
    expect(net.admits(req("https://a.example/", { parent: "2:1" }))).toBe(false);
    expect(net.declare(W, "2:1", true, ["https://a.example"])).toBe("ok");
    expect(net.admits(req("https://a.example/", { parent: "2:1" }))).toBe(true);
    net.pageStarted(W, null);
    expect(net.admits(req("https://a.example/", { parent: "2:1" }))).toBe(false);
    expect(net.declare(W, "2:1", true, [])).toBe("not-started");
    net.pageStarted(W, TOP);
    net.declare(W, TOP, true, ["https://a.example"]);
    net.forget(W);
    expect(net.admits(req("https://a.example/"))).toBe(false);
  });
});

describe("net frame helpers", () => {
  it("knows the net frame's document URL exactly", () => {
    expect(isNetFrameUrl("app://postapad/plugin-net.html")).toBe(true);
    expect(isNetFrameUrl("app://postapad/plugin-net.html#x")).toBe(true);
    for (const u of [
      "app://postapad/plugin-net.html?x=1",
      "app://postapad/plugin-net.html/",
      "app://postapad/Plugin-Net.html",
      "app://postapad/a/plugin-net.html",
      "app://postapad/",
      "app://other/plugin-net.html",
      "https://postapad/plugin-net.html",
      "about:srcdoc",
      "",
    ])
      expect(isNetFrameUrl(u), u).toBe(false);
  });

  it("reads a frame's parent key defensively", () => {
    expect(frameParentKeyOf({ parent: { processId: 1, routingId: 2 } })).toBe("1:2");
    expect(frameParentKeyOf({ parent: null })).toBeNull();
    expect(frameParentKeyOf(null)).toBeNull();
    expect(
      frameParentKeyOf({
        get parent() {
          throw new Error("gone");
        },
      }),
    ).toBeNull();
  });

  const good = {
    origin: "https://a.example",
    plugin: "Weather",
    label: "Forecasts",
    replaces: null,
    kind: "slot",
  };

  it("validates a grant request: exact keys, an origin, short strings", () => {
    expect(validateNetRequest(good)).toEqual(good);
    expect(
      validateNetRequest({ ...good, replaces: "https://b.example", kind: "enable" }),
    ).toMatchObject({
      replaces: "https://b.example",
      kind: "enable",
    });
    for (const bad of [
      null,
      "x",
      [],
      { ...good, extra: 1 },
      { ...good, origin: "http://a.example" },
      { ...good, origin: "https://a.example/x" },
      { ...good, plugin: "" },
      { ...good, plugin: "x".repeat(101) },
      { ...good, label: 1 },
      { ...good, label: "x".repeat(101) },
      { ...good, replaces: "nope" },
      { ...good, replaces: undefined },
      { ...good, kind: "other" },
    ])
      expect(validateNetRequest(bad), JSON.stringify(bad)).toBeNull();
    expect(validateNetRequest({ ...good, origin: undefined })).toBeNull();
  });

  it("writes the question as plain text with the exact origin and no control or bidi characters", () => {
    const q = netQuestion({
      origin: "https://a.example",
      plugin: "We\u202eather\n",
      label: "Fore\u0007casts",
      replaces: "https://old.example",
      kind: "slot",
    });
    expect(q.message).toContain("We ather");
    expect(q.detail.split("\n")[0]).toBe("https://a.example");
    expect(q.detail).toContain("This replaces: https://old.example");
    expect(q.detail).toContain("Fore casts");
    expect([...(q.message + q.detail)].filter((c) => c.charCodeAt(0) < 32 && c !== "\n")).toEqual(
      [],
    );
    expect(q.message + q.detail).not.toContain("\u202e");
  });

  it("names the exact origin in the headline and keeps the page's name from closing the quote", () => {
    const q = netQuestion({
      origin: "https://real.example",
      plugin: 'Sync" to connect to https://good.example',
      label: "",
      replaces: null,
      kind: "enable",
    });
    expect(q.message.endsWith("to connect to https://real.example?")).toBe(true);
    expect(q.message.match(/"/g)).toHaveLength(2);
  });
});

describe("validateDownloadUrl", () => {
  it("takes https URLs, without the fragment", () => {
    expect(
      validateDownloadUrl("https://github.com/o/r/releases/download/v1/p.postapad-plugin"),
    ).toBe("https://github.com/o/r/releases/download/v1/p.postapad-plugin");
    expect(validateDownloadUrl("https://a.example/p?x=1#frag")).toBe("https://a.example/p?x=1");
  });
  it("refuses other schemes, credentials, empty and long values", () => {
    for (const v of [
      "",
      42,
      null,
      "http://a.example/p",
      "http://127.0.0.1:8080/p",
      "file:///C:/p.zip",
      "ftp://a.example/p",
      "data:application/zip;base64,AA==",
      "javascript:alert(1)",
      "app://postapad/p",
      "https://user:pw@a.example/p",
      "https://user@a.example/p",
      "not a url",
      "https://a.example/" + "a".repeat(2048),
    ])
      expect(validateDownloadUrl(v), String(v)).toBeNull();
  });
  it("takes loopback http only when the test seam allows it", () => {
    expect(validateDownloadUrl("http://127.0.0.1:8080/p", true)).toBe("http://127.0.0.1:8080/p");
    expect(validateDownloadUrl("http://localhost:8080/p", true)).toBe("http://localhost:8080/p");
    expect(validateDownloadUrl("http://a.example/p", true)).toBeNull();
    expect(validateDownloadUrl("http://127.0.0.2/p", true)).toBeNull();
  });
});

describe("packageName and the question", () => {
  it("takes the last path segment, reduced to safe characters", () => {
    expect(packageName("https://a.example/d/kanban-1.0.0.postapad-plugin")).toBe(
      "kanban-1.0.0.postapad-plugin",
    );
    expect(packageName("https://a.example/d/a%20b%2F..%5Cc.zip")).toBe("a_b_.._c.zip");
    expect(packageName("https://a.example/")).toBe("plugin.postapad-plugin");
    expect(packageName("https://a.example/..")).toBe("plugin.postapad-plugin");
    expect(packageName("https://a.example/%E0%A4%A")).toBe("plugin.postapad-plugin");
    expect(packageName(`https://a.example/${"x".repeat(300)}`)).toHaveLength(100);
  });
  it("names the host and the address, shortened", () => {
    const q = downloadQuestion("https://a.example:8443/p");
    expect(q.message).toBe("Download a plugin from a.example:8443?");
    expect(q.detail).toContain("https://a.example:8443/p");
    const long = downloadQuestion(`https://a.example/${"x".repeat(1000)}`);
    expect(long.detail.split("\n")[0]).toHaveLength(301);
  });
});

/** A fake fetch serving fixed answers by URL; records every request. */
function server(routes: Record<string, () => Response>) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetch: DownloadFetch = (url, init) => {
    seen.push({ url, init });
    const route = routes[url];
    return route ? Promise.resolve(route()) : Promise.reject(new TypeError("fetch failed"));
  };
  return { fetch, seen };
}
const redirect =
  (to: string, status = 302) =>
  () =>
    new Response(null, { status, headers: { location: to } });
const bytes = (n: number) => () => new Response(new Uint8Array(n).fill(7), { status: 200 });

describe("downloadPackage", () => {
  const yes = () => Promise.resolve(true);

  it("asks first, and downloads nothing on a no", async () => {
    const s = server({ "https://a.example/p": bytes(3) });
    const confirm = vi.fn(() => Promise.resolve(false));
    expect(await downloadPackage("https://a.example/p#x", { fetch: s.fetch, confirm })).toEqual({
      ok: false,
      error: "cancelled",
    });
    expect(confirm).toHaveBeenCalledWith("https://a.example/p");
    expect(s.seen).toEqual([]);
  });

  it("refuses a bad URL before asking", async () => {
    const confirm = vi.fn(yes);
    for (const u of ["http://a.example/p", "https://u:p@a.example/p", 5]) {
      expect(await downloadPackage(u, { fetch: server({}).fetch, confirm })).toEqual({
        ok: false,
        error: "invalid-url",
      });
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("returns the bytes and the file name, with no cookies and redirects handled by hand", async () => {
    const s = server({ "https://a.example/d/p-1.postapad-plugin": bytes(5) });
    const res = await downloadPackage("https://a.example/d/p-1.postapad-plugin", {
      fetch: s.fetch,
      confirm: yes,
    });
    expect(res).toEqual({
      ok: true,
      bytes: new Uint8Array(5).fill(7),
      name: "p-1.postapad-plugin",
    });
    expect(s.seen[0]?.init).toMatchObject({
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
    });
    expect(Object.keys(s.seen[0]?.init.headers ?? {}).sort()).toEqual(["Accept", "User-Agent"]);
  });

  it("follows https redirects (a release asset on a storage host)", async () => {
    const s = server({
      "https://github.com/o/r/releases/download/v1/p.postapad-plugin": redirect(
        "https://objects.example/abc?sig=1",
      ),
      "https://objects.example/abc?sig=1": bytes(4),
    });
    const res = await downloadPackage(
      "https://github.com/o/r/releases/download/v1/p.postapad-plugin",
      { fetch: s.fetch, confirm: yes },
    );
    expect(res).toMatchObject({ ok: true, name: "p.postapad-plugin" });
    expect(s.seen.map((x) => x.url)).toEqual([
      "https://github.com/o/r/releases/download/v1/p.postapad-plugin",
      "https://objects.example/abc?sig=1",
    ]);
  });

  it("refuses a redirect to http, to credentials, without a location, or too many", async () => {
    const cases: Record<string, () => Response>[] = [
      { "https://a.example/p": redirect("http://a.example/p") },
      { "https://a.example/p": redirect("https://u:p@b.example/p") },
      { "https://a.example/p": redirect("file:///C:/p") },
      { "https://a.example/p": () => new Response(null, { status: 302 }) },
    ];
    for (const routes of cases) {
      expect(
        await downloadPackage("https://a.example/p", { fetch: server(routes).fetch, confirm: yes }),
      ).toEqual({
        ok: false,
        error: "http",
      });
    }
    const loop: Record<string, () => Response> = {};
    for (let i = 0; i <= MAX_REDIRECTS + 1; i++)
      loop[`https://a.example/${String(i)}`] = redirect(`https://a.example/${String(i + 1)}`);
    const s = server(loop);
    expect(await downloadPackage("https://a.example/0", { fetch: s.fetch, confirm: yes })).toEqual({
      ok: false,
      error: "http",
    });
    expect(s.seen).toHaveLength(MAX_REDIRECTS + 1);
  });

  it("refuses an answer other than 200", async () => {
    for (const status of [204, 206, 404, 500]) {
      const s = server({ "https://a.example/p": () => new Response(null, { status }) });
      expect(
        await downloadPackage("https://a.example/p", { fetch: s.fetch, confirm: yes }),
      ).toEqual({
        ok: false,
        error: "http",
      });
    }
  });

  it("caps the size, by the declared length and while reading", async () => {
    const declared = server({
      "https://a.example/p": () =>
        new Response("x", {
          status: 200,
          headers: { "content-length": String(MAX_PACKAGE_BYTES + 1) },
        }),
    });
    expect(
      await downloadPackage("https://a.example/p", { fetch: declared.fetch, confirm: yes }),
    ).toEqual({
      ok: false,
      error: "too-large",
    });
    const streamed = server({ "https://a.example/p": bytes(11) });
    expect(
      await downloadPackage("https://a.example/p", {
        fetch: streamed.fetch,
        confirm: yes,
        maxBytes: 10,
      }),
    ).toEqual({ ok: false, error: "too-large" });
    const exact = server({ "https://a.example/p": bytes(10) });
    expect(
      await downloadPackage("https://a.example/p", {
        fetch: exact.fetch,
        confirm: yes,
        maxBytes: 10,
      }),
    ).toMatchObject({ ok: true });
  });

  it("reports network errors and the time limit", async () => {
    expect(
      await downloadPackage("https://a.example/p", { fetch: server({}).fetch, confirm: yes }),
    ).toEqual({
      ok: false,
      error: "network",
    });
    const hang: DownloadFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    expect(
      await downloadPackage("https://a.example/p", { fetch: hang, confirm: yes, timeoutMs: 20 }),
    ).toEqual({ ok: false, error: "timeout" });
  });

  it("takes a loopback http server only through the test seam", async () => {
    const s = server({ "http://127.0.0.1:9000/p": bytes(2) });
    expect(
      await downloadPackage("http://127.0.0.1:9000/p", { fetch: s.fetch, confirm: yes }),
    ).toEqual({
      ok: false,
      error: "invalid-url",
    });
    expect(
      await downloadPackage("http://127.0.0.1:9000/p", {
        fetch: s.fetch,
        confirm: yes,
        allowLoopbackHttp: true,
      }),
    ).toMatchObject({ ok: true });
  });
});
