import { describe, expect, it } from "vitest";
import { loopbackApiOrigin, withDevOrigin } from "./dev-origin";

describe("the loopback GitHub origin of an unpackaged app", () => {
  it("accepts only an http loopback origin with a port", () => {
    expect(loopbackApiOrigin("http://127.0.0.1:4555")).toBe("http://127.0.0.1:4555");
    expect(loopbackApiOrigin("http://localhost:1")).toBe("http://localhost:1");
    expect(loopbackApiOrigin("https://127.0.0.1:4555")).toBeNull();
    expect(loopbackApiOrigin("http://evil.example:80")).toBeNull();
    expect(loopbackApiOrigin("http://127.0.0.1")).toBeNull();
    expect(loopbackApiOrigin("nonsense")).toBeNull();
    expect(loopbackApiOrigin(undefined)).toBeNull();
  });

  it("rewrites only GitHub API urls", async () => {
    const seen: string[] = [];
    const base = (url: string): Promise<Response> => {
      seen.push(url);
      return Promise.resolve(new Response("{}"));
    };
    const f = withDevOrigin(base, "http://127.0.0.1:9");
    await f("https://api.github.com/repos/a/b", {});
    await f("https://example.com/x", {});
    expect(seen).toEqual(["http://127.0.0.1:9/repos/a/b", "https://example.com/x"]);
    const same = withDevOrigin(base, null);
    expect(same).toBe(base);
  });
});
