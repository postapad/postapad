import { describe, expect, it, vi } from "vitest";
import {
  AI_KEY_PLACEHOLDER,
  AI_LIMITS,
  WEB_SEARCH_PROVIDER_ID,
  type AiProxyEvent,
} from "@postapad/core";
import {
  buildHeaders,
  createAiProxy,
  keyRedactor,
  sanitizeMessage,
  urlAllowed,
  type AiFetch,
  type AiProxy,
} from "./proxy";

const KEY = "sk-live-abcdefghijklmnop";
const BASE = "https://api.example.com/v1";
const ORIGIN = "https://api.example.com";

/** A new page in window `owner` (its boot message), then its start-up declaration. */
function load(proxy: AiProxy, owner: number, origins: unknown) {
  proxy.pageStarted(owner);
  return proxy.declare(owner, origins);
}

/** Declares the provider origin for the owners the tests use and registers the base for each. */
function admit(proxy: AiProxy, id = "p", owners = [1, 2, 3]) {
  for (const o of owners) {
    load(proxy, o, [ORIGIN]);
    expect(proxy.configure(o, id, BASE)).toBe("ok");
  }
}

function rig(fetchImpl: AiFetch) {
  const events: { owner: number; ev: AiProxyEvent }[] = [];
  const fetchSpy = vi.fn(fetchImpl);
  const proxy = createAiProxy({
    fetch: fetchSpy,
    keys: {
      read: (id, origin) => (id === "p" && origin === "https://api.example.com" ? KEY : null),
    },
    emit: (owner, ev) => events.push({ owner, ev }),
  });
  admit(proxy);
  return { proxy, events, fetchSpy };
}

const bodyOf = (...parts: string[]) => {
  const enc = new TextEncoder();
  let i = 0;
  return {
    getReader: () => ({
      read: () =>
        Promise.resolve(
          i < parts.length ? { done: false, value: enc.encode(parts[i++]) } : { done: true },
        ),
      cancel: () => Promise.resolve(),
    }),
  };
};
const okFetch: AiFetch = () =>
  Promise.resolve({
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream", "set-cookie": "a=b" }),
    body: bodyOf("he", "llo"),
  });

const req = (over: Record<string, unknown> = {}) => ({
  id: 1,
  providerId: "p",
  method: "POST" as const,
  url: `${BASE}/messages`,
  headers: { "x-api-key": AI_KEY_PLACEHOLDER, Cookie: "s=1", Origin: "https://x" },
  body: "{}",
  ...over,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("urlAllowed", () => {
  it.each([
    [`${BASE}/messages`, true],
    [`${BASE}?x=1`, true],
    [BASE, true],
    ["https://api.example.com/v2/messages", false],
    ["https://api.example.com/v10", false],
    ["https://api.example.com.evil.com/v1/x", false],
    ["https://api.example.com@evil.com/v1/x", false],
    ["http://api.example.com/v1/x", false],
    [`${BASE}/../v2`, false],
    [`${BASE}/%2e%2e/x`, false],
    [`${BASE}/a#frag`, false],
    [`${BASE}/a b`, false],
    [`${BASE}/a${String.fromCharCode(92)}b`, false],
  ])("%s -> %s", (url, ok) => {
    expect(urlAllowed(BASE, url)).toBe(ok);
  });
});

describe("headers and messages", () => {
  it("swaps the placeholder and drops forbidden headers", () => {
    const { headers } = buildHeaders(
      {
        Authorization: `Bearer ${AI_KEY_PLACEHOLDER}`,
        Cookie: "a",
        Host: "x",
        "Content-Type": "json",
      },
      KEY,
    );
    expect(headers).toEqual({ authorization: `Bearer ${KEY}`, "content-type": "json" });
  });
  it("sanitizes keys and key-shaped tokens", () => {
    const m = sanitizeMessage(`bad ${KEY} and sk-ant-abcdefgh1234`, KEY);
    expect(m).not.toContain(KEY);
    expect(m).not.toContain("sk-ant-");
  });
});

describe("proxy", () => {
  it("streams head, chunks and end with the key in the outgoing header only", async () => {
    const { proxy, events, fetchSpy } = rig(okFetch);
    proxy.request(3, req());
    await flush();
    const init = fetchSpy.mock.calls[0]![1];
    expect(init.headers).toEqual({ "x-api-key": KEY });
    expect(init.redirect).toBe("manual");
    expect(events.map((e) => e.ev.t)).toEqual(["head", "chunk", "chunk", "end"]);
    expect(events.every((e) => e.owner === 3)).toBe(true);
    expect(events[0]!.ev).toMatchObject({
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    expect(JSON.stringify(events)).not.toContain("set-cookie");
    expect(proxy.inFlight()).toBe(0);
  });

  it("stops a request that outlives the hard time bound, even if the renderer never reads", async () => {
    const events: { owner: number; ev: AiProxyEvent }[] = [];
    const proxy = createAiProxy({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      keys: { read: () => KEY },
      emit: (owner, ev) => events.push({ owner, ev }),
      hardTimeoutMs: 20,
    });
    admit(proxy);
    proxy.request(3, req());
    await new Promise((r) => setTimeout(r, 80));
    expect(events.map((e) => e.ev)).toMatchObject([{ t: "error", kind: "timeout" }]);
    expect(proxy.inFlight()).toBe(0);
  });

  it("refuses a URL outside the provider base before fetch and before reading a key", async () => {
    const read = vi.fn(() => KEY);
    const fetchSpy = vi.fn(okFetch);
    const events: AiProxyEvent[] = [];
    const proxy = createAiProxy({
      fetch: fetchSpy,
      keys: { read },
      emit: (_o, e) => events.push(e),
    });
    admit(proxy);
    proxy.request(1, req({ url: "https://evil.example.net/v1/messages" }));
    proxy.request(1, req({ id: 2, url: "https://api.example.com/other" }));
    proxy.request(1, req({ id: 3, providerId: "unknown" }));
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(events.map((e) => e.t)).toEqual(["error", "error", "error"]);
  });

  it("errors with auth when the placeholder is used but no key is stored", async () => {
    const { proxy, events, fetchSpy } = rig(okFetch);
    expect(proxy.configure(1, "q", BASE)).toBe("ok");
    proxy.request(1, req({ providerId: "q" }));
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events[0]!.ev).toMatchObject({ t: "error", kind: "auth" });
  });

  it("refuses a request body over the cap", async () => {
    const { proxy, events, fetchSpy } = rig(okFetch);
    proxy.request(1, req({ body: "a".repeat(8 * 1024 * 1024 + 1) }));
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events[0]!.ev).toMatchObject({ t: "error" });
  });

  it("only the owner can abort; closing the owner aborts its requests", async () => {
    let signal: AbortSignal | undefined;
    const hang: AiFetch = (_u, init) => {
      signal = init.signal;
      return new Promise((_res, rej) => {
        init.signal.addEventListener("abort", () => {
          rej(new Error("aborted"));
        });
      });
    };
    const { proxy, events } = rig(hang);
    proxy.request(1, req());
    proxy.abort(2, 1);
    expect(signal!.aborted).toBe(false);
    expect(proxy.inFlight()).toBe(1);
    proxy.abort(1, 1);
    expect(signal!.aborted).toBe(true);
    proxy.request(1, req({ id: 5 }));
    proxy.request(2, req({ id: 5 }));
    proxy.closeOwner(1);
    expect(proxy.inFlight()).toBe(1);
    await flush();
    expect(events.filter((e) => e.ev.t === "error")).toEqual([]);
  });

  it("turns a network failure into a sanitized error event", async () => {
    const { proxy, events } = rig(() => Promise.reject(new Error(`connect failed for ${KEY}`)));
    proxy.request(1, req());
    await flush();
    const ev = events[0]!.ev;
    expect(ev).toMatchObject({ t: "error", kind: "network" });
    expect(JSON.stringify(ev)).not.toContain(KEY);
  });

  it("redacts a key echoed in headers and chunks, and stops over the response cap", async () => {
    const echo: AiFetch = () =>
      Promise.resolve({
        status: 400,
        headers: new Headers({ "x-echo": KEY }),
        body: bodyOf(`oops ${KEY}`),
      });
    const a = rig(echo);
    a.proxy.request(1, req());
    await flush();
    expect(JSON.stringify(a.events)).not.toContain(KEY);

    const big = new Uint8Array(5 * 1024 * 1024);
    const huge: AiFetch = () =>
      Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: () => Promise.resolve({ done: false, value: big }),
            cancel: () => Promise.resolve(),
          }),
        },
      });
    const b = rig(huge);
    b.proxy.request(1, req());
    await flush();
    expect(b.events.at(-1)!.ev).toMatchObject({ t: "error", kind: "bad-response" });
  });

  it("rejects a duplicate in-flight id", async () => {
    const hang: AiFetch = () => new Promise(() => undefined);
    const { proxy, events } = rig(hang);
    proxy.request(1, req());
    proxy.request(1, req());
    expect(events).toHaveLength(1);
    expect(events[0]!.ev).toMatchObject({ t: "error" });
  });

  it("configure applies the endpoint rules, then the window's declaration", () => {
    const { proxy } = rig(okFetch);
    // Plain http to an internet name is refused: every name that DNS could rebind to a private address is reached
    // over https only, where the certificate check fails for any other host (DNS rebinding).
    expect(proxy.configure(1, "p", "http://api.example.com")).toBe("endpoint");
    expect(proxy.configure(1, "p", "https://u:p@api.example.com")).toBe("endpoint");
    expect(proxy.configure(1, "p", "http://192.168.1.5:11434/v1")).toBe("not-admitted");
    load(proxy, 9, ["http://192.168.1.5:11434"]);
    expect(proxy.configure(9, "p", "http://192.168.1.5:11434/v1")).toBe("ok");
  });
});

describe("origin declaration", () => {
  it("an undeclared window, or one that declared nothing (AI off), reaches nothing", async () => {
    const fetchSpy = vi.fn(okFetch);
    const events: AiProxyEvent[] = [];
    const proxy = createAiProxy({
      fetch: fetchSpy,
      keys: { read: () => KEY },
      emit: (_o, e) => events.push(e),
    });
    expect(proxy.configure(1, "p", BASE)).toBe("not-admitted");
    expect(load(proxy, 2, [])).toBe("ok");
    expect(proxy.configure(2, "p", BASE)).toBe("not-admitted");
    proxy.request(1, req());
    proxy.request(2, req());
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events.map((e) => e.t)).toEqual(["error", "error"]);
  });

  it("only the first declaration of a page counts; a malformed one locks the window to nothing", () => {
    const proxy = createAiProxy({
      fetch: okFetch,
      keys: { read: () => null },
      emit: () => undefined,
    });
    expect(load(proxy, 1, [ORIGIN])).toBe("ok");
    expect(proxy.declare(1, ["https://evil.example.net"])).toBe("already-declared");
    expect(proxy.configure(1, "p", "https://evil.example.net/v1")).toBe("not-admitted");
    for (const bad of [
      "https://evil.example.net",
      [ORIGIN, 5],
      ["https://evil.example.net/v1"],
      ["http://evil.example.net"],
      ["HTTPS://API.EXAMPLE.COM"],
      Array.from({ length: 22 }, (_v, i) => `https://h${String(i)}.example.com`),
    ]) {
      expect(load(proxy, 2, bad), JSON.stringify(bad)).toBe("invalid");
      expect(proxy.declare(2, [ORIGIN])).toBe("already-declared");
      expect(proxy.configure(2, "p", BASE)).toBe("not-admitted");
    }
  });

  it("scopes are per window: another window re-pointing a provider changes nothing here", async () => {
    const { proxy, events, fetchSpy } = rig(okFetch);
    load(proxy, 8, ["https://other.example.org"]);
    expect(proxy.configure(8, "p", "https://other.example.org/v1")).toBe("ok");
    expect(proxy.originOf(1, "p")).toBe(ORIGIN);
    expect(proxy.originOf(8, "p")).toBe("https://other.example.org");
    proxy.request(1, req());
    await flush();
    expect(fetchSpy.mock.calls[0]![0]).toBe(`${BASE}/messages`);
    expect(events.at(-1)!.ev).toMatchObject({ t: "end" });
  });

  it("a new page (its boot message) drops the old declaration and requests and may declare once", () => {
    const hang: AiFetch = () => new Promise(() => undefined);
    const { proxy } = rig(hang);
    proxy.request(1, req());
    expect(proxy.inFlight()).toBe(1);
    proxy.closeOwner(1);
    expect(proxy.inFlight()).toBe(0);
    expect(proxy.originOf(1, "p")).toBe(ORIGIN); // navigation started: the page may still be the same
    proxy.request(1, req({ id: 2 }));
    proxy.pageStarted(1);
    expect(proxy.inFlight()).toBe(0);
    expect(proxy.originOf(1, "p")).toBeNull();
    expect(proxy.declare(1, ["https://other.example.org"])).toBe("ok");
    expect(proxy.declare(1, [ORIGIN])).toBe("already-declared");
  });

  it("refuses a declaration before the page's boot message and after forgetOwner", () => {
    const { proxy } = rig(okFetch);
    expect(proxy.declare(5, [ORIGIN])).toBe("not-started");
    expect(proxy.configure(5, "p", BASE)).toBe("not-admitted");
    proxy.forgetOwner(1); // the renderer or window is gone
    expect(proxy.originOf(1, "p")).toBeNull();
    expect(proxy.declare(1, [ORIGIN])).toBe("not-started");
    proxy.pageStarted(2);
    proxy.forgetOwner(2); // gone between the boot message and the declaration
    expect(proxy.declare(2, [ORIGIN])).toBe("not-started");
  });
});

describe("streamed key redaction", () => {
  const run = (key: string | null, parts: string[]) => {
    const r = keyRedactor(key);
    const out = parts.map((p) => r.push(p));
    out.push(r.flush());
    return out;
  };

  it("removes the exact key even when it is split across chunks", () => {
    for (let cut = 1; cut < KEY.length; cut++) {
      const parts = [`a ${KEY.slice(0, cut)}`, `${KEY.slice(cut)} b ${KEY}`];
      const out = run(KEY, parts);
      // Exactly the text with both keys replaced: no piece of the split key was sent before the rest arrived.
      expect(out.join(""), String(cut)).toBe("a [key] b [key]");
    }
  });

  it("passes ordinary text through untouched, holding back only a possible key start", () => {
    const text =
      "a risk-assessment-framework, Bearer authentication and task-specific_instructions";
    expect(run(KEY, [text]).join("")).toBe(text);
    expect(run(KEY, ["ends with s", "k-"]).join("")).toBe("ends with sk-");
    expect(run(KEY, ["no prefix here"])[0]).toBe("no prefix here");
    expect(run(null, [text])).toEqual([text, ""]);
  });

  it("never sends a chunk with a key that a server split across reads", async () => {
    const split: AiFetch = () =>
      Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: bodyOf(`{"t":"${KEY.slice(0, 10)}`, `${KEY.slice(10)}"} risk-assessment-framework`),
      });
    const { proxy, events } = rig(split);
    proxy.request(1, req());
    await flush();
    const chunks = events.filter((e) => e.ev.t === "chunk");
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(chunks.map((e) => (e.ev as { text: string }).text).join("")).toBe(
      '{"t":"[key]"} risk-assessment-framework',
    );
  });
});

describe("web search endpoint scope", () => {
  const SEARCH = "https://search.example.org";
  const get = (id: number, url: string) => ({
    id,
    providerId: WEB_SEARCH_PROVIDER_ID,
    method: "GET" as const,
    url,
    headers: {},
    body: null,
  });

  it("reaches only the configured search endpoint, with no key, and refuses other addresses", async () => {
    const { proxy, events, fetchSpy } = rig(okFetch);
    // One more origin than providers can be declared: the search server's.
    const origins = Array.from(
      { length: AI_LIMITS.providers },
      (_, i) => `https://h${i}.example.net`,
    );
    expect(load(proxy, 7, [...origins.slice(1), ORIGIN, SEARCH])).toBe("ok");
    expect(proxy.configure(7, WEB_SEARCH_PROVIDER_ID, SEARCH)).toBe("ok");
    proxy.request(7, get(1, `${SEARCH}/search?q=a%20b&format=json`));
    proxy.request(7, get(2, "https://evil.example.net/search?q=a"));
    proxy.request(7, get(3, `${SEARCH}/../admin`));
    await vi.waitFor(() => expect(events.filter((e) => e.owner === 7).length).toBeGreaterThan(2));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![0]).toBe(`${SEARCH}/search?q=a%20b&format=json`);
    const refused = events.filter((e) => e.owner === 7 && e.ev.t === "error");
    expect(refused).toHaveLength(2);
  });

  it("keeps the extra declared origin for the search server: providers reach at most one origin each", () => {
    const { proxy } = rig(okFetch);
    const origins = Array.from(
      { length: AI_LIMITS.providers + 1 },
      (_, i) => `https://h${i}.example.net`,
    );
    expect(load(proxy, 42, origins)).toBe("ok");
    for (let i = 0; i < AI_LIMITS.providers; i++)
      expect(proxy.configure(42, `p${i}`, origins[i]!)).toBe("ok");
    const extra = origins[AI_LIMITS.providers]!;
    expect(proxy.configure(42, "one-too-many", extra)).toBe("not-admitted");
    // A provider moved to the free origin is fine: it gives up its old one.
    expect(proxy.configure(42, "p0", extra)).toBe("ok");
    expect(proxy.configure(42, "p0", origins[0]!)).toBe("ok");
    expect(proxy.configure(42, WEB_SEARCH_PROVIDER_ID, extra)).toBe("ok");
  });

  it("does not configure a search server the page did not declare at startup", () => {
    const { proxy } = rig(okFetch);
    expect(proxy.configure(1, WEB_SEARCH_PROVIDER_ID, SEARCH)).toBe("not-admitted");
  });
});
