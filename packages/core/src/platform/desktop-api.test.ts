import { describe, expect, it } from "vitest";
import {
  CHANNEL_KINDS,
  CHANNELS,
  MIN_SHELL,
  CAMERA_SHELL_API,
  NET_FRAME_SHELL_API,
  PANE_WINDOWS_SHELL_API,
  RELAY_SHELL_API,
  REMOTE_ACCESS_SHELL_API,
  SHELL_API,
  isRemoteAccessConfig,
  WEB_SEARCH_ORIGIN_SHELL_API,
} from "./desktop-api";

type Key = keyof typeof CHANNELS;

describe("desktop API contract", () => {
  it("is at SHELL_API 11 (plugin net frame, optional dialogs, ai and github groups, agy check/confirm, github getBlobs, pane windows, web search origin, relay connections, camera and remote access), and the web build needs at least MIN_SHELL 4", () => {
    expect(SHELL_API).toBe(11);
    expect(NET_FRAME_SHELL_API).toBe(11);
    expect(REMOTE_ACCESS_SHELL_API).toBe(10);
    expect(MIN_SHELL).toBe(4);
    expect(MIN_SHELL).toBeLessThanOrEqual(SHELL_API);
    // Features an older shell lacks are gated in the web app, never by raising MIN_SHELL.
    expect(PANE_WINDOWS_SHELL_API).toBe(8);
    expect(WEB_SEARCH_ORIGIN_SHELL_API).toBe(8);
    expect(RELAY_SHELL_API).toBe(9);
    expect(CAMERA_SHELL_API).toBe(9);
    expect(PANE_WINDOWS_SHELL_API).toBeGreaterThan(MIN_SHELL);
  });

  it("has the remote access channels with their kinds", () => {
    const remote = (Object.keys(CHANNELS) as Key[])
      .filter((k) => CHANNELS[k].startsWith("pp:remote:"))
      .map((k) => [CHANNELS[k], CHANNEL_KINDS[k]]);
    expect(Object.fromEntries(remote)).toEqual({
      "pp:remote:state": "invoke",
      "pp:remote:start": "invoke",
      "pp:remote:stop": "invoke",
      "pp:remote:admin": "invoke",
      "pp:remote:peer": "invoke",
      "pp:remote:changed": "push",
    });
  });

  it("accepts only a known bind and an unprivileged whole port as a remote access config", () => {
    expect(isRemoteAccessConfig({ bind: "loopback", port: 8787 })).toBe(true);
    expect(isRemoteAccessConfig({ bind: "lan", port: 1024 })).toBe(true);
    expect(isRemoteAccessConfig({ bind: "tailscale", port: 65535 })).toBe(true);
    for (const bad of [
      null,
      "loopback",
      { bind: "all", port: 8787 },
      { bind: "loopback", port: 80 },
      { bind: "loopback", port: 65536 },
      { bind: "loopback", port: 8787.5 },
      { bind: "loopback", port: "8787" },
      { bind: "loopback", port: 8787, host: "0.0.0.0" },
    ]) {
      expect(isRemoteAccessConfig(bad)).toBe(false);
    }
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

  it("has the plugin channels (an optional group, detected by presence) with their kinds", () => {
    const plugins = (Object.keys(CHANNELS) as Key[])
      .filter((k) => CHANNELS[k].startsWith("pp:plugins:"))
      .map((k) => [CHANNELS[k], CHANNEL_KINDS[k]]);
    expect(Object.fromEntries(plugins)).toEqual({
      "pp:plugins:declare-net": "invoke",
      "pp:plugins:download": "invoke",
      "pp:plugins:request-net": "invoke",
      "pp:plugins:narrow-net": "invoke",
    });
  });
});
