// Antigravity CLI provider (desktop only). The Electron main process runs `agy -p`; this adapter only hands it a
// prompt and turns the pushed text chunks into stream events. No key, no endpoint, no tools: the CLI answers once.
import { AiError } from "../errors";
import type { AgyEvent } from "../../platform/desktop-api";
import type {
  AbortSignalLike,
  AiChatRequest,
  AiChatResult,
  AiProvider,
  AiProviderConfig,
  AiStreamEvent,
} from "../types";

/** The part of `PostapadDesktop["ai"]["agy"]` the adapter uses. */
export interface AgyBridge {
  run(req: { readonly id: number; readonly prompt: string }): void;
  abort(id: number): void;
  onEvent(cb: (event: AgyEvent) => void): () => void;
}

/** Ids are unique in this page across every provider instance. */
let nextId = 1;

/** One prompt for the CLI: the system text, then the conversation (a lone user message is sent as it is). */
export function agyPrompt(req: AiChatRequest): string {
  const parts: string[] = [];
  if (req.system) parts.push(req.system);
  if (req.messages.length === 1 && req.messages[0]?.role === "user") {
    parts.push(req.messages[0].content);
  } else {
    for (const m of req.messages)
      parts.push(`${m.role === "user" ? "User" : "Assistant"}:\n${m.content}`);
  }
  return parts.join("\n\n");
}

export function createAgyProvider(bridge: AgyBridge) {
  return (config: AiProviderConfig): AiProvider => ({
    config,
    listModels: () => Promise.resolve([]),
    chat(req, signal: AbortSignalLike, onEvent: (e: AiStreamEvent) => void): Promise<AiChatResult> {
      if (signal.aborted) return Promise.reject(new AiError("aborted", "Cancelled."));
      if (req.tools && req.tools.length > 0) {
        return Promise.reject(new AiError("unsupported", "The Antigravity CLI cannot call tools."));
      }
      const model = config.model ?? "agy";
      const id = nextId++;
      return new Promise<AiChatResult>((resolve, reject) => {
        let text = "";
        const done = (): void => {
          off();
          signal.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          bridge.abort(id);
          done();
          reject(new AiError("aborted", "Cancelled."));
        };
        const off = bridge.onEvent((ev) => {
          if (ev.id !== id) return;
          if (ev.t === "chunk") {
            text += ev.text;
            onEvent({ type: "text", text: ev.text });
          } else if (ev.t === "end") {
            done();
            onEvent({ type: "stop", reason: "end" });
            resolve({ model, text, thinking: "", stop: "end", usage: null });
          } else {
            done();
            reject(new AiError(ev.kind, ev.message, { afterOutput: text.length > 0 }));
          }
        });
        signal.addEventListener("abort", onAbort);
        onEvent({ type: "start", model });
        bridge.run({ id, prompt: agyPrompt(req) });
      });
    },
  });
}
