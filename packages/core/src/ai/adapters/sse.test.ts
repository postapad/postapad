import { describe, expect, it } from "vitest";
import { createSseParser, readChunks, sseEvents, type SseEvent } from "./sse";

const parseAll = (chunks: string[]): SseEvent[] => {
  const p = createSseParser();
  const out: SseEvent[] = [];
  for (const c of chunks) out.push(...p.push(c));
  out.push(...p.end());
  return out;
};

async function* gen(chunks: string[]): AsyncGenerator<string> {
  await Promise.resolve();
  for (const c of chunks) yield c;
}

describe("sse parser", () => {
  it("reads LF and CRLF events", () => {
    const expected = [
      { event: "a", data: "1" },
      { event: "message", data: "2" },
    ];
    expect(parseAll(["event: a\ndata: 1\n\ndata: 2\n\n"])).toEqual(expected);
    expect(parseAll(["event: a\r\ndata: 1\r\n\r\ndata: 2\r\n\r\n"])).toEqual(expected);
    expect(parseAll(["event: a\rdata: 1\r\rdata: 2\r\r"])).toEqual(expected);
  });
  it("joins multi-line data and ignores comments and unknown fields", () => {
    expect(parseAll([": ping\nid: 7\ndata: a\ndata: b\nretry: 5\n\n"])).toEqual([
      { event: "message", data: "a\nb" },
    ]);
  });
  it("handles every split point, including inside CRLF", () => {
    const text = 'event: x\r\ndata: {"a":1}\r\n\r\ndata: second\r\n\r\n';
    const whole = parseAll([text]);
    expect(whole).toHaveLength(2);
    for (let i = 1; i < text.length; i++) {
      expect(parseAll([text.slice(0, i), text.slice(i)])).toEqual(whole);
    }
    expect(parseAll(text.split(""))).toEqual(whole);
  });
  it("strips one space after the colon only, and a leading BOM", () => {
    expect(parseAll(["﻿data:  two\n\ndata:none\n\n"])).toEqual([
      { event: "message", data: " two" },
      { event: "message", data: "none" },
    ]);
  });
  it("delivers a last event that lacks its blank line", () => {
    expect(parseAll(["data: tail"])).toEqual([{ event: "message", data: "tail" }]);
  });
  it("emits events from an async body", async () => {
    const out: SseEvent[] = [];
    const ac = new AbortController();
    for await (const e of sseEvents(gen(["data: 1\n", "\ndata: 2\n\n"]), ac.signal)) out.push(e);
    expect(out.map((e) => e.data)).toEqual(["1", "2"]);
  });
  it("stops waiting on a silent body when aborted", async () => {
    const ac = new AbortController();
    const hang = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<string>>(() => undefined),
      }),
    };
    const run = (async () => {
      for await (const c of readChunks(hang, ac.signal)) expect(c).toBe("");
    })();
    ac.abort();
    await expect(run).rejects.toMatchObject({ kind: "aborted" });
  });
});
