// What the app knows about a model's context window, asked from the user's configured server once per model and
// kept for the session: `describeModel` where the provider has it, else the model list. The answer is waited for
// with the transport's own request timeouts, never raced against a timer of ours: how much of a note a job sends
// must not depend on how fast the server is. It is null only when the server says nothing about the size or
// does not answer at all (the job would fail the same way), and then the provider's default input size is used.
import type { AiProvider } from "@postapad/core";

const known = new Map<string, Promise<number | null>>();

const keyOf = (p: AiProvider, model: string): string =>
  JSON.stringify([p.config.id, p.config.kind, p.config.baseUrl, model]);

async function ask(p: AiProvider, model: string, signal: AbortSignal): Promise<number | null> {
  try {
    if (p.describeModel) return (await p.describeModel(model, signal)).contextLength;
    const list = await p.listModels(signal);
    return list.find((m) => m.id === model)?.contextLength ?? null;
  } catch {
    return null;
  }
}

/** The model's context length in tokens, or null when the server does not say (or cannot be reached). */
export function modelContext(p: AiProvider, model: string): Promise<number | null> {
  const key = keyOf(p, model);
  let hit = known.get(key);
  if (!hit) {
    hit = ask(p, model, new AbortController().signal);
    known.set(key, hit);
    // An unknown answer is asked again next time (the server may be up by then).
    void hit.then((v) => {
      if (v === null) known.delete(key);
    });
  }
  return hit;
}

/** Forgets what is known (tests). */
export function clearModelFacts(): void {
  known.clear();
}
