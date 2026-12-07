// Scripted `AiHttpTransport` for tests (here and in the apps): replays prepared responses in order and records
// every request. No network, no timers.
import { isAborted } from "./sse";
import type { AbortSignalLike, AiHttpRequest, AiHttpResponse, AiHttpTransport } from "../types";

export interface FakeResponse {
  /** Default 200. */
  status?: number;
  /** Lower-case names. */
  headers?: Record<string, string>;
  /** Body text chunks, delivered one per read. */
  chunks?: readonly string[];
  /** After the chunks the body throws this instead of ending (a cut connection). */
  endWith?: Error;
  /** After the chunks the body never ends (until the reader gives up, e.g. on abort). */
  hang?: boolean;
  /** The transport call itself rejects with this (refused connection, blocked request). */
  reject?: Error;
}

export interface FakeTransport {
  transport: AiHttpTransport;
  requests: AiHttpRequest[];
}

const never = (): Promise<never> =>
  new Promise<never>(() => {
    /* never settles */
  });

async function* bodyOf(r: FakeResponse): AsyncGenerator<string> {
  for (const c of r.chunks ?? []) {
    await Promise.resolve();
    yield c;
  }
  if (r.endWith) throw r.endWith;
  if (r.hang === true) await never();
}

/** `script` is a list consumed in order, or a function of the request and its 0-based call number. */
export function createFakeTransport(
  script: readonly FakeResponse[] | ((req: AiHttpRequest, n: number) => FakeResponse),
): FakeTransport {
  const requests: AiHttpRequest[] = [];
  const transport: AiHttpTransport = (req, signal: AbortSignalLike) => {
    const n = requests.length;
    requests.push(req);
    if (isAborted(signal)) return Promise.reject(new Error("aborted"));
    const r = typeof script === "function" ? script(req, n) : script[n];
    if (!r) return Promise.reject(new Error("fake transport: no scripted response"));
    if (r.reject) return Promise.reject(r.reject);
    const res: AiHttpResponse = {
      status: r.status ?? 200,
      headers: r.headers ?? {},
      body: bodyOf(r),
    };
    return Promise.resolve(res);
  };
  return { transport, requests };
}

/** Wraps event objects as SSE text (`event:` line only when a name is given). */
export function sseText(events: readonly { event?: string; data: unknown }[]): string[] {
  return events.map(
    (e) =>
      `${e.event === undefined ? "" : `event: ${e.event}\n`}data: ${
        typeof e.data === "string" ? e.data : JSON.stringify(e.data)
      }\n\n`,
  );
}
