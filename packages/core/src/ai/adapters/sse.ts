// Server-sent-event parsing and the small HTTP helpers both protocol adapters share. Pure: no fetch, no timers,
// no TextDecoder (the transport already hands over decoded text).
import { AiError, errorFromHttp, isAiError, redactSecrets } from "../errors";
import type { AbortSignalLike, AiHttpRequest, AiHttpResponse, AiHttpTransport } from "../types";

export interface SseEvent {
  /** The `event:` field; "message" when absent. */
  event: string;
  /** `data:` lines joined with "\n". */
  data: string;
}

export interface SseParser {
  /** Feed the next text chunk; returns the events completed by it. */
  push(chunk: string): SseEvent[];
  /** The stream ended: returns a last event that lacked its closing blank line. */
  end(): SseEvent[];
}

/** Incremental SSE parser: CRLF/LF/CR line ends (also split across chunks), multi-line data, comments. */
export function createSseParser(): SseParser {
  let buf = "";
  let event = "";
  let data: string[] = [];
  let hasData = false;
  let first = true;

  const dispatch = (out: SseEvent[]): void => {
    if (hasData) out.push({ event: event === "" ? "message" : event, data: data.join("\n") });
    event = "";
    data = [];
    hasData = false;
  };

  const line = (l: string, out: SseEvent[]): void => {
    if (l === "") {
      dispatch(out);
      return;
    }
    if (l.startsWith(":")) return;
    const i = l.indexOf(":");
    const name = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? "" : l.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "event") event = value;
    else if (name === "data") {
      data.push(value);
      hasData = true;
    }
  };

  const drain = (final: boolean, out: SseEvent[]): void => {
    for (;;) {
      let i = -1;
      for (let k = 0; k < buf.length; k++) {
        const c = buf[k];
        if (c === "\n" || c === "\r") {
          i = k;
          break;
        }
      }
      if (i < 0) return;
      // A trailing CR may be the first half of CRLF: wait for the next chunk.
      if (buf[i] === "\r" && i === buf.length - 1 && !final) return;
      line(buf.slice(0, i), out);
      buf = buf.slice(buf[i] === "\r" && buf[i + 1] === "\n" ? i + 2 : i + 1);
    }
  };

  return {
    push(chunk) {
      if (first && chunk !== "") {
        first = false;
        if (chunk.startsWith("﻿")) chunk = chunk.slice(1);
      }
      buf += chunk;
      const out: SseEvent[] = [];
      drain(false, out);
      return out;
    },
    end() {
      const out: SseEvent[] = [];
      drain(true, out);
      if (buf !== "") {
        line(buf, out);
        buf = "";
      }
      dispatch(out);
      return out;
    },
  };
}

/** Reads the flag through a call so control-flow narrowing never assumes it stays false across awaits. */
export const isAborted = (s: AbortSignalLike): boolean => s.aborted;

export const abortedError = (): AiError => new AiError("aborted", "Cancelled");

/** Turns anything thrown below the adapter into an `AiError` with the secrets removed. */
export function asAiError(e: unknown, secrets: readonly string[], afterOutput: boolean): AiError {
  if (isAiError(e)) {
    if (afterOutput && !e.afterOutput) {
      return new AiError(e.kind, e.message, {
        status: e.status,
        retryAfterMs: e.retryAfterMs,
        afterOutput: true,
        ...(e.wait ? { wait: e.wait } : {}),
        ...(e.tokens ? { tokens: e.tokens } : {}),
      });
    }
    return e;
  }
  const msg = e instanceof Error ? e.message : "request failed";
  return new AiError("network", redactSecrets(msg, secrets).slice(0, 500), { afterOutput });
}

/** Yields the body chunks; an abort ends the wait at once (even when the transport never settles). */
export async function* readChunks(
  body: AsyncIterable<string>,
  signal: AbortSignalLike,
): AsyncGenerator<string> {
  if (isAborted(signal)) throw abortedError();
  const it = body[Symbol.asyncIterator]();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(abortedError());
    };
  });
  aborted.catch(() => undefined);
  signal.addEventListener("abort", onAbort);
  try {
    for (;;) {
      const r = await Promise.race([it.next(), aborted]);
      if (isAborted(signal)) throw abortedError();
      if (r.done === true) return;
      yield r.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    const closing = it.return?.();
    if (closing) closing.catch(() => undefined);
  }
}

/** Parsed SSE events of a response body, in order. */
export async function* sseEvents(
  body: AsyncIterable<string>,
  signal: AbortSignalLike,
): AsyncGenerator<SseEvent> {
  const parser = createSseParser();
  for await (const chunk of readChunks(body, signal)) {
    for (const ev of parser.push(chunk)) yield ev;
  }
  for (const ev of parser.end()) yield ev;
}

const ERROR_BODY_CAP = 16_000;

/**
 * Sends the request and returns the response when its status is 2xx; otherwise reads the (capped) error body and
 * throws the mapped `AiError`. `secrets` are removed from every message.
 */
export async function sendChecked(
  transport: AiHttpTransport,
  req: AiHttpRequest,
  signal: AbortSignalLike,
  secrets: readonly string[],
  nowMs: number,
): Promise<AiHttpResponse> {
  if (isAborted(signal)) throw abortedError();
  let res: AiHttpResponse;
  try {
    res = await transport(req, signal);
  } catch (e) {
    throw isAborted(signal) ? abortedError() : asAiError(e, secrets, false);
  }
  if (res.status >= 200 && res.status < 300) return res;
  let text = "";
  try {
    for await (const c of readChunks(res.body, signal)) {
      text += c;
      if (text.length >= ERROR_BODY_CAP) break;
    }
  } catch (e) {
    if (isAborted(signal)) throw abortedError();
    if (isAiError(e) && e.kind === "aborted") throw e;
    /* unreadable error body: fall back to the status alone */
  }
  throw errorFromHttp(res.status, text, res.headers, secrets, nowMs);
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Reads a nested property of unknown JSON; undefined when any step is missing. */
export function dig(v: unknown, ...path: string[]): unknown {
  let cur = v;
  for (const k of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

export const asString = (v: unknown): string | null => (typeof v === "string" ? v : null);
export const asNumber = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** Base URL without trailing slashes. */
export const trimBase = (u: string): string => u.replace(/\/+$/, "");
