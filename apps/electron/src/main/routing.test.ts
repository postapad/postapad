import { describe, expect, it } from "vitest";
import { cspHeader, netFrameCspHeader } from "../../../web/csp";
import {
  isAppOrigin,
  mimeFor,
  resolveRequest,
  responseHeaders,
  routeLayered,
  serveLayered,
  SHELL_OWNED,
  type ReadableLayer,
} from "./routing";

const listed = new Set([
  "index.html",
  "assets/app-abc123.js",
  "assets/style.css",
  "icons/icon-192.png",
  "manifest.webmanifest",
]);
const get = (url: string, dest = "") => resolveRequest("GET", url, dest, listed);

describe("resolveRequest", () => {
  it("serves listed files and the navigation fallback", () => {
    expect(get("app://postapad/")).toMatchObject({
      status: 200,
      file: "index.html",
      navigation: true,
    });
    expect(get("app://postapad/?view=note&note=X")).toMatchObject({
      status: 200,
      file: "index.html",
    });
    expect(get("app://postapad/index.html")).toMatchObject({ status: 200, file: "index.html" });
    expect(get("app://postapad/assets/app-abc123.js")).toMatchObject({
      status: 200,
      file: "assets/app-abc123.js",
      navigation: false,
      mime: "text/javascript; charset=utf-8",
    });
    expect(get("app://postapad/icons/icon-192.png")).toMatchObject({
      status: 200,
      mime: "image/png",
    });
  });

  it("answers 404 for wrong hosts, schemes and unlisted files", () => {
    for (const url of [
      "app://other/",
      "app://POSTAPAD.evil/",
      "https://postapad/",
      "app://postapad/sw.js",
      "app://postapad/CNAME",
      "app://postapad/missing.js",
      "app://postapad/%252e%252e/x",
    ]) {
      expect(get(url).status, url).toBe(404);
    }
  });

  it("answers 400 for traversal, separators, controls and credentials", () => {
    for (const url of [
      "app://postapad/%2e%2e/x",
      "app://postapad/assets/%2e%2e/%2e%2e/x",
      "app://postapad/../x",
      "app://postapad/a%2fb",
      "app://postapad/a%5cb",
      "app://postapad/a\\b",
      "app://postapad/C:%5cwindows",
      "app://postapad/a%00b",
      "app://postapad/a//b",
      "app://postapad//a",
      "app://postapad/%",
      "app://user:pw@postapad/",
      "app://postapad:8080/",
    ]) {
      expect(get(url).status, url).toBe(400);
    }
  });

  it("answers 405 for other methods and allows HEAD", () => {
    expect(resolveRequest("POST", "app://postapad/", "", listed).status).toBe(405);
    expect(resolveRequest("HEAD", "app://postapad/", "", listed).status).toBe(200);
  });

  it("falls back to index.html only for navigations", () => {
    expect(get("app://postapad/notes/anything")).toMatchObject({ status: 200, file: "index.html" });
    expect(get("app://postapad/x.js", "document")).toMatchObject({
      status: 200,
      file: "index.html",
    });
    expect(get("app://postapad/x.js", "script").status).toBe(404);
  });

  it("404s when index.html itself is not listed", () => {
    expect(resolveRequest("GET", "app://postapad/", "", new Set()).status).toBe(404);
  });
});

describe("mime and headers", () => {
  it("maps extensions from the fixed table", () => {
    expect(mimeFor("a.css")).toBe("text/css; charset=utf-8");
    expect(mimeFor("a.WASM")).toBe("application/wasm");
    expect(mimeFor("manifest.webmanifest")).toBe("application/manifest+json; charset=utf-8");
    expect(mimeFor("a.svg")).toBe("image/svg+xml");
    expect(mimeFor("a.bin")).toBe("application/octet-stream");
    expect(mimeFor("noext")).toBe("application/octet-stream");
  });

  it("only the net frame page gets the net frame policy, the rest keep the page policy", () => {
    const net = responseHeaders("text/html; charset=utf-8", "plugin-net.html");
    expect(net["Content-Security-Policy"]).toBe(netFrameCspHeader());
    expect(net["Content-Security-Policy"]).toContain("script-src 'none'");
    expect(net["Content-Security-Policy"]).toContain("frame-ancestors 'self'");
    for (const f of ["index.html", "a/plugin-net.html", "plugin-net.html.js", undefined])
      expect(responseHeaders("text/html", f)["Content-Security-Policy"], String(f)).toBe(
        cspHeader(),
      );
  });

  it("every response carries the CSP from the web module", () => {
    const h = responseHeaders("text/plain");
    expect(h["Content-Security-Policy"]).toBe(cspHeader());
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Cross-Origin-Resource-Policy"]).toBe("same-origin");
  });
});

describe("isAppOrigin", () => {
  it("accepts only app://postapad", () => {
    expect(isAppOrigin("app://postapad/")).toBe(true);
    expect(isAppOrigin("app://postapad/?view=note")).toBe(true);
    for (const u of [
      "app://evil/",
      "https://postapad/",
      "app://postapad@evil/",
      "app://postapad:1/",
      "x",
    ]) {
      expect(isAppOrigin(u), u).toBe(false);
    }
  });
});

describe("layered routing", () => {
  const layer = (name: string, files: string[]) => ({ name, listed: new Set(files) });
  const current = layer("new", ["index.html", "assets/app-new.js", "rust-licenses.txt"]);
  const previous = layer("old", ["index.html", "assets/app-old.js", "assets/shared.js"]);
  const embedded = layer("embedded", ["index.html", "assets/app-emb.js", "assets/shared.js"]);
  const route = (url: string, dest = "") =>
    routeLayered("GET", url, dest, current, [previous, embedded]);
  const from = (url: string, dest = "") => {
    const f = route(url, dest).from;
    return f === null || f === "shell" ? f : f.name;
  };

  it("serves the running layer first, shell-owned files from the shell", () => {
    expect(SHELL_OWNED.has("rust-licenses.txt")).toBe(true);
    expect(from("app://postapad/", "document")).toBe("new");
    expect(from("app://postapad/assets/app-new.js")).toBe("new");
    expect(from("app://postapad/rust-licenses.txt")).toBe("shell");
    expect(
      routeLayered("GET", "app://postapad/rust-licenses.txt", "", layer("x", []), []).from,
    ).toBe("shell");
  });

  it("falls back in order for a non-navigation miss (a window still on the old layer)", () => {
    expect(from("app://postapad/assets/app-old.js")).toBe("old");
    expect(from("app://postapad/assets/shared.js")).toBe("old");
    expect(from("app://postapad/assets/app-emb.js")).toBe("embedded");
    expect(route("app://postapad/assets/none.js")).toMatchObject({
      from: null,
      route: { status: 404 },
    });
  });

  it("never takes index.html from a fallback", () => {
    const bare = layer("bare", ["assets/a.js"]);
    for (const [url, dest] of [
      ["app://postapad/", "document"],
      ["app://postapad/index.html", ""],
      ["app://postapad/settings", ""],
    ] as const) {
      const r = routeLayered("GET", url, dest, bare, [previous, embedded]);
      expect(r.from, url).toBeNull();
      expect(r.route.status, url).toBe(404);
    }
  });

  it("keeps every check of resolveRequest", () => {
    expect(route("app://postapad/../x").route.status).toBe(400);
    expect(route("app://evil/assets/app-old.js").route.status).toBe(404);
    expect(routeLayered("POST", "app://postapad/", "document", current, []).route.status).toBe(405);
  });
});

describe("serveLayered", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const corruptError = new Error("corrupt");
  const mk = (id: string | null, files: Record<string, string | Error>): ReadableLayer => ({
    id,
    listed: new Set(Object.keys(files)),
    read: (p) => {
      const v = files[p];
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(bytes(v ?? ""));
    },
  });

  function deps(current: ReadableLayer, fallbacks: ReadableLayer[] = []) {
    const events: string[] = [];
    return {
      events,
      deps: {
        current: () => current,
        fallbacks: () => fallbacks,
        readShell: (p: string) =>
          p === "rust-licenses.txt" ? Promise.resolve(bytes("shell")) : Promise.reject(new Error()),
        isCorrupt: (e: unknown) => e === corruptError,
        onCorrupt: (l: ReadableLayer): void => {
          events.push(`corrupt ${l.id}`);
        },
        onUnreadable: () => events.push("unreadable"),
      },
    };
  }
  const text = (b: unknown) => new TextDecoder().decode(b as Uint8Array);

  it("answers with the layer's bytes and the shell's headers; HEAD has no body", async () => {
    const d = deps(mk("1.1.0+0123456789ab", { "index.html": "page", "a.js": "js" }));
    const r = await serveLayered("GET", "app://postapad/", "document", d.deps);
    expect(r.status).toBe(200);
    expect(text(r.body)).toBe("page");
    expect(r.headers).toEqual(responseHeaders("text/html; charset=utf-8"));
    const h = await serveLayered("HEAD", "app://postapad/a.js", "", d.deps);
    expect(h).toMatchObject({ status: 200, body: null });
    expect(
      text((await serveLayered("GET", "app://postapad/rust-licenses.txt", "", d.deps)).body),
    ).toBe("shell");
  });

  it("reports a corrupt file of the layer and answers 404", async () => {
    const d = deps(mk("1.1.0+0123456789ab", { "index.html": "page", "a.js": corruptError }));
    const r = await serveLayered("GET", "app://postapad/a.js", "", d.deps);
    expect(r.status).toBe(404);
    expect(r.headers["Content-Security-Policy"]).toBe(cspHeader());
    expect(d.events).toEqual(["corrupt 1.1.0+0123456789ab"]);
  });

  it("answers a page load with a corrupt file from the layer the rollback switched to", async () => {
    const bad = mk("1.1.0+0123456789ab", { "index.html": corruptError });
    const good = mk(null, { "index.html": "embedded page" });
    let current = bad;
    const events: string[] = [];
    const d = {
      ...deps(bad).deps,
      current: () => current,
      onCorrupt: async (l: ReadableLayer) => {
        events.push(`corrupt ${l.id}`);
        await Promise.resolve();
        current = good;
        events.push("rolled back");
      },
    };
    const r = await serveLayered("GET", "app://postapad/", "document", d);
    expect(r.status).toBe(200);
    expect(text(r.body)).toBe("embedded page");
    // Without a fetch destination (Linux sends none for app:// page loads) the page path alone decides.
    current = bad;
    const again = await serveLayered("GET", "app://postapad/", "", d);
    expect(text(again.body)).toBe("embedded page");
    expect(events).toEqual([
      "corrupt 1.1.0+0123456789ab",
      "rolled back",
      "corrupt 1.1.0+0123456789ab",
      "rolled back",
    ]);
  });

  it("tries a page load once more only, and a failed rollback still answers", async () => {
    const bad = mk("1.1.0+0123456789ab", { "index.html": corruptError });
    const events: string[] = [];
    const d = {
      ...deps(bad).deps,
      onCorrupt: (l: ReadableLayer) => {
        events.push(`corrupt ${l.id}`);
        return Promise.reject(new Error("rollback failed"));
      },
    };
    expect((await serveLayered("GET", "app://postapad/", "document", d)).status).toBe(404);
    expect(events).toEqual(["corrupt 1.1.0+0123456789ab", "corrupt 1.1.0+0123456789ab"]);
  });

  it("logs other read errors without blaming the layer", async () => {
    const d = deps(mk(null, { "index.html": new Error("EIO") }));
    expect((await serveLayered("GET", "app://postapad/", "document", d.deps)).status).toBe(404);
    expect(d.events).toEqual(["unreadable"]);
  });

  it("answers route errors with their status", async () => {
    const d = deps(mk(null, { "index.html": "page" }));
    expect((await serveLayered("GET", "app://postapad/%2e%2e/x", "", d.deps)).status).toBe(400);
    expect((await serveLayered("GET", "app://postapad/x.js", "", d.deps)).status).toBe(404);
    expect(d.events).toEqual([]);
  });
});
