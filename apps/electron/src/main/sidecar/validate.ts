// Renderer request check in main: allowlisted method, params shape (the client package's own table) and
// frame size. Pure; the sidecar enforces the full rules again.
import {
  RENDERER_METHODS,
  utf8Bytes,
  validateParams,
  type SidecarLimits,
} from "@postapad/sidecar-client";

export type RequestCheck =
  { ok: true } | { ok: false; code: "unknown-method" | "bad-params" | "too-large"; rule: string };

const ALLOWED: ReadonlySet<string> = new Set(RENDERER_METHODS);

export function checkRendererRequest(
  req: { id: number; method: string; params: unknown },
  limits: SidecarLimits,
): RequestCheck {
  if (req.method.startsWith("$") || !ALLOWED.has(req.method)) {
    return { ok: false, code: "unknown-method", rule: "method" };
  }
  const problem = validateParams(req.method, req.params, limits);
  if (problem !== null) return { ok: false, code: "bad-params", rule: "params" };
  // Wire id and conn add at most ~40 bytes around the serialized params.
  const bytes = utf8Bytes(JSON.stringify(req.params)) + req.method.length + 64;
  if (bytes > limits.maxFrameBytes) return { ok: false, code: "too-large", rule: "size" };
  return { ok: true };
}
