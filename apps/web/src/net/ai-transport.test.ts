import { describe, expect, it } from "vitest";
import { AiError, type AiHttpRequest } from "@postapad/core";
import { createAiFetchTransport, type AiTransportTimers } from "./ai-transport";

const req = (url = "https://api.example.com/v1/x"): AiHttpRequest => ({
  providerId: "p",
  method: "POST",
  url,
  headers: { "x-test": "1" },
  body: "{}",
});

class FakeTimers implements AiTransportTimers {
  pending = new Map<number, { fn: () => void; ms: number }>();
  private n = 0;
  set(fn: () => void, ms: number): unknown {
    this.n += 1;
    this.pending.set(this.n, { fn, ms });
    return this.n;
  }
  clear(h: unknown): void {
    this.pending.delete(h as number);
  }
  fireAll(): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    all.forEach((t) => t.fn());
  }
}

const streamOf = (chunks: string[], hang = false): ReadableStream<Uint8Array> => {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
      else if (!hang) c.close();
      else return new Promise<void>(() => undefined);
    },
  });
};

const collect = async (it: AsyncIterable<string>): Promise<string> => {
  let s = "";
  for await (const x of it) s += x;
  return s;
};

describe("ai fetch transport", () => {
  it("streams decoded text, lower-cases headers and sends no credentials", async () => {
    let init: RequestInit | undefined;
    const t = createAiFetchTransport({
      timers: new FakeTimers(),
      fetch: async (_u, i) => {
        init = i;
        return new Response(streamOf(["he", "llo"]), { status: 200, headers: { "X-Foo": "Bar" } });
      },
    });
    const res = await t(req(), new AbortController().signal);
    expect(res.status).toBe(200);
    expect(res.headers["x-foo"]).toBe("Bar");
    expect(await collect(res.body)).toBe("hello");
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
  });

  it("uses the longer first-byte timeout for local servers", async () => {
    const timers = new FakeTimers();
    const mk = (url: string) =>
      createAiFetchTransport({ timers, fetch: async () => new Response("x") })(
        req(url),
        new AbortController().signal,
      );
    let ms: number[] = [];
    const orig = timers.set.bind(timers);
    timers.set = (fn, m) => (ms.push(m), orig(fn, m));
    await mk("https://api.example.com/v1");
    await mk("http://localhost:11434/v1");
    ms = ms.filter((m) => m !== 90_000);
    expect(ms).toEqual([60_000, 600_000]);
  });

  it("maps a first-byte timeout to timeout", async () => {
    const timers = new FakeTimers();
    const t = createAiFetchTransport({
      timers,
      fetch: (_u, i) =>
        new Promise((_r, rej) => {
          i.signal?.addEventListener("abort", () => rej(new DOMException("a", "AbortError")));
        }),
    });
    const p = t(req(), new AbortController().signal);
    timers.fireAll();
    await expect(p).rejects.toMatchObject({ kind: "timeout" });
  });

  it("maps abort to aborted, before and during the request", async () => {
    const t = createAiFetchTransport({
      timers: new FakeTimers(),
      fetch: (_u, i) =>
        new Promise((_r, rej) => {
          i.signal?.addEventListener("abort", () => rej(new DOMException("a", "AbortError")));
        }),
    });
    const pre = new AbortController();
    pre.abort();
    await expect(t(req(), pre.signal)).rejects.toMatchObject({ kind: "aborted" });
    const c = new AbortController();
    const p = t(req(), c.signal);
    c.abort();
    await expect(p).rejects.toMatchObject({ kind: "aborted" });
  });

  it("maps TypeError to blocked online and network offline", async () => {
    const failing = async (): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    };
    const online = createAiFetchTransport({
      timers: new FakeTimers(),
      fetch: failing,
      isOnline: () => true,
    });
    await expect(online(req(), new AbortController().signal)).rejects.toMatchObject({
      kind: "blocked",
    });
    const offline = createAiFetchTransport({
      timers: new FakeTimers(),
      fetch: failing,
      isOnline: () => false,
    });
    await expect(offline(req(), new AbortController().signal)).rejects.toMatchObject({
      kind: "network",
    });
  });

  it("times out an idle stream after output and marks afterOutput", async () => {
    const timers = new FakeTimers();
    const t = createAiFetchTransport({
      timers,
      fetch: async () => new Response(streamOf(["a"], true)),
    });
    const res = await t(req(), new AbortController().signal);
    const it = res.body[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe("a");
    const next = it.next();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    timers.fireAll();
    const err = await next.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: "timeout", afterOutput: true });
    expect(err).toMatchObject({ wait: { which: "idle", ms: 90_000 } });
  });

  it("uses the request's own waits and says which one ran out", async () => {
    const timers = new FakeTimers();
    const ms: number[] = [];
    const orig = timers.set.bind(timers);
    timers.set = (fn, m) => (ms.push(m), orig(fn, m));
    const t = createAiFetchTransport({
      timers,
      fetch: (_u, i) =>
        new Promise((_r, rej) => {
          i.signal?.addEventListener("abort", () => rej(new DOMException("a", "AbortError")));
        }),
    });
    const p = t(
      { ...req("http://localhost:11434/api/chat"), timeouts: { firstByteMs: 1_200_000 } },
      new AbortController().signal,
    );
    expect(ms).toEqual([1_200_000]);
    timers.fireAll();
    await expect(p).rejects.toMatchObject({
      kind: "timeout",
      wait: { which: "first-byte", ms: 1_200_000 },
    });
  });

  it("counts every chunk, thinking included, as activity for the idle wait", async () => {
    const timers = new FakeTimers();
    const ms: number[] = [];
    const orig = timers.set.bind(timers);
    timers.set = (fn, m) => (ms.push(m), orig(fn, m));
    const thinking = (s: string): string =>
      `${JSON.stringify({ message: { role: "assistant", content: "", thinking: s }, done: false })}\n`;
    const t = createAiFetchTransport({
      timers,
      fetch: async () => new Response(streamOf([thinking("a"), thinking("b"), thinking("c")])),
    });
    const res = await t(req("http://localhost:11434/api/chat"), new AbortController().signal);
    const it = res.body[Symbol.asyncIterator]();
    for (let i = 0; i < 3; i++) {
      await it.next();
      // The idle wait restarts for every chunk: never more than one at a time.
      expect(timers.pending.size).toBeLessThanOrEqual(1);
    }
    expect(ms.filter((m) => m === 300_000).length).toBeGreaterThanOrEqual(3);
  });
});
