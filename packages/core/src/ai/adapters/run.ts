// Retry wrapper (timeouts and backoff policy live in `errors.ts`). Time and randomness are injected, so tests run
// without real time and nothing here orders work by a clock.
import { AiError, isAiError, retryDelayMs } from "../errors";
import type {
  AbortSignalLike,
  AiChatRequest,
  AiChatResult,
  AiProvider,
  AiStreamEvent,
} from "../types";
import { abortedError, asAiError, isAborted } from "./sse";

export interface RetryDeps {
  /** Resolves after `ms`; must resolve early (or reject) when the signal aborts. */
  sleep(ms: number, signal: AbortSignalLike): Promise<void>;
  /** [0, 1) */
  random(): number;
  /** Called before each wait (for "retrying in n s" UI). */
  onRetry?(err: AiError, attempt: number, delayMs: number): void;
}

/**
 * Runs `fn`, retrying retryable failures with backoff (`retryDelayMs`). An error that is not retryable (including
 * anything after output started) is thrown at once. An abort ends the wait and throws `aborted`.
 */
export async function runWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  deps: RetryDeps,
  signal: AbortSignalLike,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (isAborted(signal)) throw abortedError();
    try {
      return await fn(attempt);
    } catch (e) {
      if (isAborted(signal)) throw abortedError();
      const err = isAiError(e) ? e : asAiError(e, [], false);
      const delay = retryDelayMs(err, attempt + 1, () => deps.random());
      if (delay === null) throw err;
      deps.onRetry?.(err, attempt + 1, delay);
      await deps.sleep(delay, signal);
      if (isAborted(signal)) throw abortedError();
    }
  }
}

/** `provider.chat` with retries; a repeated `start` event from a retried attempt is not forwarded twice. */
export function chatWithRetry(
  provider: AiProvider,
  req: AiChatRequest,
  signal: AbortSignalLike,
  onEvent: (e: AiStreamEvent) => void,
  deps: RetryDeps,
): Promise<AiChatResult> {
  let started = false;
  return runWithRetry(
    () =>
      provider.chat(req, signal, (e) => {
        if (e.type === "start") {
          if (started) return;
          started = true;
        }
        onEvent(e);
      }),
    deps,
    signal,
  );
}
