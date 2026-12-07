import { describe, expect, it } from "vitest";
import {
  CHANNEL_KINDS,
  CHANNELS,
  MIN_SHELL,
  PANE_WINDOWS_SHELL_API,
  SHELL_API,
  WEB_SEARCH_ORIGIN_SHELL_API,
} from "./desktop-api";

type Key = keyof typeof CHANNELS;

describe("desktop API contract", () => {
  it("is at SHELL_API 8 (optional dialogs, ai and github groups, agy check/confirm, github getBlobs, pane windows, web search origin), and the web build needs at least MIN_SHELL 4", () => {
    expect(SHELL_API).toBe(8);
    expect(MIN_SHELL).toBe(4);
    expect(MIN_SHELL).toBeLessThanOrEqual(SHELL_API);
    // Features an older shell lacks are gated in the web app, never by raising MIN_SHELL.
    expect(PANE_WINDOWS_SHELL_API).toBe(8);
    expect(WEB_SEARCH_ORIGIN_SHELL_API).toBe(8);
    expect(PANE_WINDOWS_SHELL_API).toBeGreaterThan(MIN_SHELL);
  });

  it("gives every channel a kind, and no kind without a channel", () => {
    expect(Object.keys(CHANNEL_KINDS).sort()).toEqual(Object.keys(CHANNELS).sort());
    for (const kind of Object.values(CHANNEL_KINDS)) {
      expect(["sync", "invoke", "send", "push"]).toContain(kind);
    }
  });

  it("uses distinct `pp:` channel names", () => {
    const names = Object.values(CHANNELS);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^pp:[a-z]+(?:[:-][a-z]+)*$/);
  });

  it("has the web-layer channels with their kinds", () => {
    const web = (Object.keys(CHANNELS) as Key[])
      .filter((k) => CHANNELS[k].startsWith("pp:web:"))
      .map((k) => [CHANNELS[k], CHANNEL_KINDS[k]]);
    expect(Object.fromEntries(web)).toEqual({
      "pp:web:state": "invoke",
      "pp:web:download": "invoke",
      "pp:web:cancel": "invoke",
      "pp:web:apply": "invoke",
      "pp:web:apply-anyway": "invoke",
      "pp:web:prepared": "send",
      "pp:web:booted": "send",
      "pp:web:boot-failed": "send",
      "pp:web:changed": "push",
      "pp:web:prepare": "push",
    });
  });
});
