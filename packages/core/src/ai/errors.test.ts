import { describe, expect, it } from "vitest";
import {
  AI_NETWORK,
  AiError,
  errorFromHttp,
  parseRetryAfter,
  redactSecrets,
  retryDelayMs,
} from "./errors";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

describe("errorFromHttp", () => {
  it("maps statuses to kinds", () => {
    const kind = (s: number, body = "") => errorFromHttp(s, body, {}, [], NOW).kind;
    expect(kind(401)).toBe("auth");
    expect(kind(403)).toBe("permission");
    expect(kind(404)).toBe("not-found");
    expect(kind(408)).toBe("timeout");
    expect(kind(413)).toBe("context-length");
    expect(kind(429)).toBe("rate-limit");
    expect(kind(500)).toBe("overloaded");
    expect(kind(529)).toBe("overloaded");
    expect(kind(400)).toBe("http");
    expect(kind(400, '{"error":{"message":"prompt is too long: 300000 tokens"}}')).toBe(
      "context-length",
    );
    expect(kind(400, '{"error":"model context length exceeded"}')).toBe("context-length");
  });
  it("reads the provider message, redacts keys and keeps status and retry-after", () => {
    const e = errorFromHttp(
      429,
      '{"error":{"type":"rate_limit_error","message":"slow down, key sk-ant-api03-ABCDEFGHIJKL"}}',
      { "retry-after": "3" },
      [],
      NOW,
    );
    expect(e).toBeInstanceOf(AiError);
    expect(e.message).toBe("HTTP 429: slow down, key [key]");
    expect(e.status).toBe(429);
    expect(e.retryAfterMs).toBe(3000);
    expect(e.retryable).toBe(true);
    expect(errorFromHttp(502, "<html>", {}, [], NOW).message).toBe("HTTP 502");
  });
});

describe("retry policy", () => {
  it("retries only retryable kinds, at most maxRetries, never after output", () => {
    const net = new AiError("network", "x");
    expect(retryDelayMs(net, 1, () => 0)).toBe(500);
    expect(retryDelayMs(net, 1, () => 0.999999)).toBe(1000);
    expect(retryDelayMs(net, 2, () => 0.999999)).toBe(4000);
    expect(retryDelayMs(net, AI_NETWORK.maxRetries + 1, () => 0)).toBeNull();
    expect(retryDelayMs(net, 0, () => 0)).toBeNull();
    expect(retryDelayMs(new AiError("auth", "x"), 1, () => 0)).toBeNull();
    expect(retryDelayMs(new AiError("aborted", "x"), 1, () => 0)).toBeNull();
    expect(
      retryDelayMs(new AiError("overloaded", "x", { afterOutput: true }), 1, () => 0),
    ).toBeNull();
  });
  it("honours a short Retry-After and gives up on a long one", () => {
    expect(retryDelayMs(new AiError("rate-limit", "x", { retryAfterMs: 7000 }), 1, () => 0)).toBe(
      7000,
    );
    expect(
      retryDelayMs(new AiError("rate-limit", "x", { retryAfterMs: 600_000 }), 1, () => 0),
    ).toBeNull();
  });
  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter(undefined, NOW)).toBeNull();
    expect(parseRetryAfter("12", NOW)).toBe(12_000);
    expect(parseRetryAfter(new Date(NOW + 5000).toUTCString(), NOW)).toBe(5000);
    expect(parseRetryAfter(new Date(NOW - 5000).toUTCString(), NOW)).toBe(0);
    expect(parseRetryAfter("soon", NOW)).toBeNull();
  });
});

describe("errorFromHttp: models without tool support", () => {
  const kind = (status: number, body: string) => errorFromHttp(status, body, {}, [], NOW).kind;
  it("maps a 400 about tools to unsupported", () => {
    expect(
      kind(
        400,
        '{"error":{"message":"registry.ollama.ai/library/gemma:latest does not support tools"}}',
      ),
    ).toBe("unsupported");
    expect(kind(400, '{"error":"tools not supported by this model"}')).toBe("unsupported");
    expect(kind(400, '{"error":{"message":"Tools are not supported"}}')).toBe("unsupported");
  });
  it("leaves other statuses and other 400s alone", () => {
    expect(kind(500, "does not support tools")).toBe("overloaded");
    expect(kind(400, '{"error":"bad request"}')).toBe("http");
  });
});

describe("redactSecrets", () => {
  it("removes known secrets and key-shaped tokens", () => {
    expect(redactSecrets("key=mysecretvalue!", ["mysecretvalue"])).toBe("key=[key]!");
    expect(redactSecrets("Authorization: Bearer abcdefgh12345", [])).toBe("Authorization: [key]");
    expect(redactSecrets("sk-proj-1234567890abcdefXYZ", [])).toBe("[key]");
    expect(redactSecrets("short ab", ["ab"])).toBe("short ab");
  });
  it("leaves words that merely contain sk- alone", () => {
    const text = "a risk-assessment-framework and task-specific_instructions";
    expect(redactSecrets(text, [])).toBe(text);
    expect(redactSecrets(`x sk-ant-abcdefgh1234 (sk-proj-1234567890abcdef)`, [])).toBe(
      "x [key] ([key])",
    );
  });
  it("masks bearer tokens and x-api-key values but keeps the header name", () => {
    expect(redactSecrets("Authorization: Bearer abc.def-ghi_jkl=", [])).toBe(
      "Authorization: [key]",
    );
    expect(redactSecrets("x-api-key: sk-ant-api03-ABCDEFGHIJ", [])).toBe("x-api-key: [key]");
    expect(redactSecrets('{"x-api-key":"AbCdEfGh12345678"}', [])).toBe('{"x-api-key":"[key]"}');
    expect(redactSecrets("x-api-key=short", [])).toBe("x-api-key=short");
  });
});
