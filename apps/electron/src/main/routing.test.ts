import { describe, expect, it } from "vitest";
import { cspHeader } from "../../../web/csp";
import { isAppOrigin, mimeFor, resolveRequest, responseHeaders } from "./routing";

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
