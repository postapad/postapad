// Plugin support in main: the safe-mode start address, the network declaration and filter rule, and package downloads
// (URL rule, the user's yes first, redirects, size cap, time limit) against a fake fetch.
import { describe, expect, it, vi } from "vitest";
import {
  createPluginNet,
  downloadPackage,
  downloadQuestion,
  frameKeyOf,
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
  const FRAME = "1:1";
  const req = (url: string, o: { frame?: string | null; type?: string; wc?: number } = {}) => ({
    url,
    resourceType: o.type ?? "xhr",
    webContentsId: "wc" in o ? o.wc : W,
    frame: o.frame === undefined ? FRAME : o.frame,
  });

  it("admits nothing before a declaration", () => {
    const net = createPluginNet();
    expect(net.admits(req("https://a.example/"))).toBe(false);
    net.pageStarted(W, FRAME);
    expect(net.admits(req("https://a.example/"))).toBe(false);
  });

  it("admits the declared origins for the booted frame's fetches only", () => {
    const net = createPluginNet();
    net.pageStarted(W, FRAME);
    expect(net.declare(W, FRAME, true, ["https://a.example", "http://127.0.0.1:8080"])).toBe("ok");
    expect(net.admits(req("https://a.example/api?q=1"))).toBe(true);
    expect(net.admits(req("https://a.example:443/api"))).toBe(true);
    expect(net.admits(req("http://127.0.0.1:8080/x", { type: "other" }))).toBe(true);
    expect(net.admits(req("http://127.0.0.1:8081/x"))).toBe(false);
    expect(net.admits(req("http://a.example/"))).toBe(false);
    expect(net.admits(req("https://b.a.example/"))).toBe(false);
    expect(net.admits(req("https://user:pw@a.example/"))).toBe(false);
    // A WebSocket: wss on a declared https origin, ws only on a declared loopback origin.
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
    expect(net.admits(req("https://a.example/", { frame: "1:2" }))).toBe(false);
    expect(net.admits(req("https://a.example/", { frame: null }))).toBe(false);
    expect(net.admits(req("https://a.example/", { wc: undefined }))).toBe(false);
    expect(net.admits(req("https://a.example/", { wc: 8 }))).toBe(false);
  });

  it("takes one declaration per page, from the main window's booted frame", () => {
    const net = createPluginNet();
    expect(net.declare(W, FRAME, true, [])).toBe("not-started");
    net.pageStarted(W, FRAME);
    expect(net.declare(W, "1:2", true, [])).toBe("not-started");
    expect(net.declare(W, null, true, [])).toBe("not-started");
    expect(net.declare(W, FRAME, false, [])).toBe("not-main-window");
    expect(net.declare(W, FRAME, true, ["http://a.example"])).toBe("invalid");
    expect(net.declare(W, FRAME, true, ["https://a.example"])).toBe("ok");
    expect(net.declare(W, FRAME, true, ["https://b.example"])).toBe("already-declared");
    expect(net.admits(req("https://b.example/"))).toBe(false);
  });

  it("drops the declaration with the next page, an untrusted boot, or the window", () => {
    const net = createPluginNet();
    net.pageStarted(W, FRAME);
    net.declare(W, FRAME, true, ["https://a.example"]);
    net.pageStarted(W, "2:1"); // a new document (after a process swap: another frame)
    expect(net.admits(req("https://a.example/"))).toBe(false);
    expect(net.admits(req("https://a.example/", { frame: "2:1" }))).toBe(false);
    expect(net.declare(W, "2:1", true, ["https://a.example"])).toBe("ok");
    expect(net.admits(req("https://a.example/", { frame: "2:1" }))).toBe(true);
    net.pageStarted(W, null);
    expect(net.admits(req("https://a.example/", { frame: "2:1" }))).toBe(false);
    expect(net.declare(W, "2:1", true, [])).toBe("not-started");
    net.pageStarted(W, FRAME);
    net.declare(W, FRAME, true, ["https://a.example"]);
    net.forget(W);
    expect(net.admits(req("https://a.example/"))).toBe(false);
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
