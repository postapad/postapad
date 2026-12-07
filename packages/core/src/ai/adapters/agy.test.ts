import { describe, expect, it } from "vitest";
import type { AgyEvent } from "../../platform/desktop-api";
import type { AiProviderConfig, AiStreamEvent } from "../types";
import { agyPrompt, createAgyProvider } from "./agy";

const config: AiProviderConfig = {
  id: "agy",
  name: "Antigravity CLI",
  kind: "agy-cli",
  preset: "agy",
  baseUrl: "",
  model: null,
  rememberKey: false,
};
const req = {
  model: "",
  system: "Be brief.",
  messages: [{ role: "user" as const, content: "Hi" }],
  maxTokens: 100,
  effort: null,
  stopSequences: [],
};

function rig() {
  let cb: ((e: AgyEvent) => void) | null = null;
  const runs: { id: number; prompt: string }[] = [];
  const aborts: number[] = [];
  const bridge = {
    run: (r: { id: number; prompt: string }) => void runs.push(r),
    abort: (id: number) => void aborts.push(id),
    onEvent: (c: (e: AgyEvent) => void) => {
      cb = c;
      return () => {
        cb = null;
      };
    },
  };
  const ctl = new AbortController();
  return {
    provider: createAgyProvider(bridge)(config),
    runs,
    aborts,
    ctl,
    push: (e: AgyEvent) => cb?.(e),
  };
}

describe("agy provider", () => {
  it("builds one prompt and streams text to a result", async () => {
    const r = rig();
    const seen: AiStreamEvent[] = [];
    const p = r.provider.chat(req, r.ctl.signal, (e) => seen.push(e));
    const run = r.runs[0]!;
    expect(run.prompt).toBe("Be brief.\n\nHi");
    r.push({ id: run.id + 99, t: "chunk", text: "other" });
    r.push({ id: run.id, t: "chunk", text: "Hel" });
    r.push({ id: run.id, t: "chunk", text: "lo" });
    r.push({ id: run.id, t: "end" });
    await expect(p).resolves.toMatchObject({ text: "Hello", stop: "end", model: "agy" });
    expect(seen.map((e) => e.type)).toEqual(["start", "text", "text", "stop"]);
  });

  it("maps a main error to AiError and keeps the kind", async () => {
    const r = rig();
    const p = r.provider.chat(req, r.ctl.signal, () => undefined);
    r.push({ id: r.runs[0]!.id, t: "error", kind: "cli", message: "exit 3" });
    await expect(p).rejects.toMatchObject({ kind: "cli" });
  });

  it("abort tells main and rejects as aborted", async () => {
    const r = rig();
    const p = r.provider.chat(req, r.ctl.signal, () => undefined);
    r.ctl.abort();
    await expect(p).rejects.toMatchObject({ kind: "aborted" });
    expect(r.aborts).toEqual([r.runs[0]!.id]);
  });

  it("refuses tools and lists no models", async () => {
    const r = rig();
    await expect(
      r.provider.chat(
        { ...req, tools: [{ name: "t", description: "d", inputSchema: {} }] },
        r.ctl.signal,
        () => undefined,
      ),
    ).rejects.toMatchObject({ kind: "unsupported" });
    expect(await r.provider.listModels(r.ctl.signal)).toEqual([]);
  });

  it("flattens a multi-turn conversation", () => {
    expect(
      agyPrompt({
        ...req,
        system: null,
        messages: [
          { role: "user", content: "a" },
          { role: "assistant", content: "b" },
        ],
      }),
    ).toBe("User:\na\n\nAssistant:\nb");
  });
});
