// Opt-in live check of Dreaming against a real model on the made-up vault in fixtures/ai/dream/ (not a CI gate).
// Runs only when POSTAPAD_AI_LIVE_BASE is set (same variables as ai-live.test.ts; POSTAPAD_AI_LIVE_MODELS names the
// model). It prints how many candidates were asked, how many answers survived verification, what each survivor is
// and why the rest were dropped, so a person can judge them. Nothing is asserted about the model's quality.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createOllamaProvider,
  createOpenAiCompatibleProvider,
  dreamPrompt,
  findDreamCandidates,
  verifyDreamAnswer,
  type AbortSignalLike,
  type AiHttpRequest,
  type AiHttpResponse,
  type AiProvider,
  type DreamCandidateNote,
  type DreamRequest,
} from "../src";

const base = process.env.POSTAPAD_AI_LIVE_BASE ?? "";
const model = (process.env.POSTAPAD_AI_LIVE_MODELS ?? "").split(",")[0]?.trim() ?? "";
const liveKey = process.env.POSTAPAD_AI_LIVE_KEY ?? null;
const kind = process.env.POSTAPAD_AI_LIVE_KIND === "ollama" ? "ollama" : "openai-compatible";
// Core has no DOM lib: describe the few fetch members the test uses.
interface LiveResponse {
  status: number;
  headers: { forEach(cb: (value: string, name: string) => void): void };
  body: {
    getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> };
  } | null;
}
declare const fetch: (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string | null; signal: unknown },
) => Promise<LiveResponse>;

declare const process: { env: Record<string, string | undefined> };

async function nodeTransport(req: AiHttpRequest, signal: AbortSignalLike): Promise<AiHttpResponse> {
  const ctrl = new AbortController();
  const abort = (): void => ctrl.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort);
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: ctrl.signal,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  async function* body(): AsyncGenerator<string> {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) return;
        yield dec.decode(part.value, { stream: true });
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return { status: res.status, headers, body: body() };
}

const provider = (): AiProvider =>
  (kind === "ollama" ? createOllamaProvider() : createOpenAiCompatibleProvider())(
    {
      id: "live",
      name: "live",
      kind,
      preset: null,
      baseUrl: base,
      model: null,
      rememberKey: false,
    },
    {
      transport: nodeTransport,
      keys: {
        has: () => Promise.resolve(liveKey !== null),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        forRequest: () => Promise.resolve(liveKey),
      },
    },
  );

const fx = fileURLToPath(new URL("../../../fixtures/ai/dream/", import.meta.url));
const vault = JSON.parse(readFileSync(join(fx, "vault.json"), "utf8")) as {
  now: string;
  labels: string[];
  groups: string[];
  exclude: string[];
  notes: DreamCandidateNote[];
};

describe.skipIf(base === "" || model === "")("Dreaming live", () => {
  it(
    "asks the model about every candidate and verifies the answers",
    async () => {
      const byId = new Map(vault.notes.map((n) => [n.id, n]));
      const cands = findDreamCandidates(vault.notes, {
        now: vault.now,
        exclude: vault.exclude,
        labels: vault.labels,
      });
      const lines: string[] = [];
      let none = 0;
      let kept = 0;
      for (const c of cands) {
        const req: DreamRequest = {
          candidate: c,
          notes: c.notes.map((id) => {
            const n = byId.get(id)!;
            return { id, title: n.title, group: n.group, text: n.body, cut: false };
          }),
          labels: vault.labels,
          groups: vault.groups,
          allowAdditions: false,
          web: false,
        };
        const { system, user } = dreamPrompt(req, "compact");
        let text = "";
        try {
          const res = await provider().chat(
            {
              model,
              system,
              messages: [{ role: "user", content: user }],
              maxTokens: 800,
              effort: null,
              stopSequences: [],
            },
            new AbortController().signal,
            () => undefined,
          );
          text = res.text;
        } catch (e) {
          lines.push(`${c.id}: request failed ${String(e)}`);
          continue;
        }
        const v = verifyDreamAnswer(req, text, {
          current: (id) => {
            const n = byId.get(id.toUpperCase());
            return n && !n.trashed
              ? { id: n.id, title: n.title, group: n.group, body: n.body }
              : null;
          },
        });
        if (v.ok) {
          kept++;
          lines.push(`${c.id}: KEPT ${JSON.stringify(v.proposal.change)} | ${v.proposal.why}`);
        } else if (v.none) {
          none++;
          lines.push(`${c.id}: none`);
        } else
          lines.push(
            `${c.id}: dropped ${v.reason} (${v.detail}) <- ${text.slice(0, 300).replaceAll("\n", " ")}`,
          );
      }
      const summary = `DREAM LIVE ${model}: ${cands.length} candidates, ${kept} kept, ${none} none\n${lines.join("\n")}`;
      console.log(summary);
      const out = process.env.POSTAPAD_DREAM_LIVE_OUT;
      if (out) writeFileSync(out, summary);
      expect(cands.length).toBeGreaterThan(0);
    },
    30 * 60_000,
  );
});
