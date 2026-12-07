import { describe, expect, it } from "vitest";
import {
  AI_KEY_PLACEHOLDER,
  createFakeTransport,
  newAiSettings,
  sseText,
  type AiProviderConfig,
  type AiSettings,
} from "@postapad/core";
import { fakeDesktop } from "../desktop/fake-api";
import { createAiRuntime } from "./runtime";
import type { SecretStore } from "./secret-store";

const cfg = (over: Partial<AiProviderConfig> = {}): AiProviderConfig => ({
  id: "p",
  name: "p",
  kind: "openai-compatible",
  preset: null,
  baseUrl: "https://api.example.com/v1",
  model: "m",
  rememberKey: false,
  ...over,
});
const on = (providers: AiProviderConfig[]): AiSettings => ({
  ...newAiSettings(),
  enabled: true,
  providers,
});
const memorySecrets = (): SecretStore => {
  const m = new Map<string, string>();
  return {
    has: (n) => Promise.resolve(m.has(n)),
    get: (n) => Promise.resolve(m.get(n) ?? null),
    set: (n, v) => Promise.resolve(void m.set(n, v)),
    remove: (n) => Promise.resolve(void m.delete(n)),
  };
};
const retry = { sleep: () => Promise.resolve(), random: () => 0 };
const request = {
  model: "m",
  system: null,
  messages: [{ role: "user" as const, content: "hi" }],
  maxTokens: 10,
  effort: null,
  stopSequences: [],
};
const reply = () =>
  sseText([
    { data: { choices: [{ delta: { content: "hello" } }] } },
    { data: { choices: [{ delta: {}, finish_reason: "stop" }] } },
    { data: "[DONE]" },
  ]);

describe("createAiRuntime", () => {
  it("builds nothing while AI is off or has no usable provider", () => {
    const secrets = memorySecrets();
    const off = { ...on([cfg()]), enabled: false };
    expect(createAiRuntime({ settings: () => off, platform: { kind: "web", secrets } })).toBeNull();
    expect(
      createAiRuntime({ settings: () => on([]), platform: { kind: "web", secrets } }),
    ).toBeNull();
  });

  it("keeps session keys across runtime rebuilds on the same window", async () => {
    const secrets = memorySecrets();
    const mk = () =>
      createAiRuntime({ settings: () => on([cfg()]), platform: { kind: "web", secrets }, retry })!;
    await mk().keys.set("p", "sk-session", false);
    expect(await mk().keys.forRequest("p")).toBe("sk-session");
  });

  it("runs a job through the adapter on the web with the stored key", async () => {
    const fake = createFakeTransport([{ chunks: reply() }]);
    const rt = createAiRuntime({
      settings: () => on([cfg()]),
      platform: { kind: "web", secrets: memorySecrets() },
      transport: fake.transport,
      retry,
    })!;
    await rt.keys.set("p", "sk-web-key", false);
    const job = rt.jobs.enqueue({
      skillId: "s",
      providerId: "p",
      model: "m",
      noteId: null,
      request,
    });
    await rt.jobs.idle();
    const done = rt.jobs.getJobs().find((j) => j.id === job.id)!;
    expect(done.state).toBe("done");
    expect(done.text).toBe("hello");
    expect(fake.requests[0]!.headers.authorization).toBe("Bearer sk-web-key");
    expect(JSON.stringify(rt.jobs.getJobs())).not.toContain("sk-web-key");
  });

  it("uses the Anthropic adapter for that kind", async () => {
    const fake = createFakeTransport([{ chunks: [] }]);
    const rt = createAiRuntime({
      settings: () => on([cfg({ kind: "anthropic", baseUrl: "https://api.anthropic.com" })]),
      platform: { kind: "web", secrets: memorySecrets() },
      transport: fake.transport,
      retry,
    })!;
    await rt.keys.set("p", "sk-ant-key", false);
    await rt.registry
      .get(on([cfg({ kind: "anthropic", baseUrl: "https://api.anthropic.com" })]), "p")
      .listModels(new AbortController().signal)
      .catch(() => undefined);
    expect(fake.requests[0]?.headers["x-api-key"]).toBe("sk-ant-key");
  });

  it("on the desktop sends the placeholder and registers the base before a key is set", async () => {
    const { api } = fakeDesktop();
    const calls: string[] = [];
    const ai = {
      ...api.ai,
      configure: (id: string, base: string) =>
        Promise.resolve(void calls.push(`configure ${id} ${base}`)),
      keys: {
        ...api.ai.keys,
        has: () => Promise.resolve(true),
        set: (id: string) => Promise.resolve(void calls.push(`set ${id}`)),
      },
    };
    const fake = createFakeTransport([{ chunks: reply() }]);
    const rt = createAiRuntime({
      settings: () => on([cfg({ baseUrl: "http://nas:11434/v1" })]),
      platform: { kind: "desktop", ai },
      transport: fake.transport,
      retry,
    })!;
    await rt.keys.set("p", "sk-desktop-key", true);
    expect(calls).toEqual(["configure p http://nas:11434/v1", "set p"]);
    rt.jobs.enqueue({ skillId: "s", providerId: "p", model: "m", noteId: null, request });
    await rt.jobs.idle();
    expect(fake.requests[0]!.headers.authorization).toBe(`Bearer ${AI_KEY_PLACEHOLDER}`);
  });

  it("follows settings changes: a provider turned off stops new jobs", () => {
    let s = on([cfg()]);
    const rt = createAiRuntime({
      settings: () => s,
      platform: { kind: "web", secrets: memorySecrets() },
      transport: createFakeTransport([]).transport,
      retry,
    })!;
    s = { ...s, enabled: false };
    expect(() =>
      rt.jobs.enqueue({ skillId: "s", providerId: "p", model: "m", noteId: null, request }),
    ).toThrow();
  });
});
