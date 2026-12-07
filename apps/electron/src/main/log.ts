// Main-process log: JSON lines, rotated at 1 MiB, never containing secrets, paths or URLs (only schemes).
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export interface RedactContext {
  home: string;
  vault?: string | null;
}

const MAX_BYTES = 1024 * 1024;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces paths, URLs and secret-shaped tokens inside a string value. */
export function redactString(value: string, ctx: RedactContext): string {
  let out = value;
  // Longest path first, in both slash styles.
  const paths: [string | null | undefined, string][] = [
    [ctx.vault, "<vault>"],
    [ctx.home, "~"],
  ];
  for (const [p, label] of paths) {
    if (!p) continue;
    for (const variant of new Set([p, p.replace(/\\/g, "/"), p.replace(/\//g, "\\")])) {
      out = out.replace(new RegExp(escapeRe(variant), "gi"), label);
    }
  }
  out = out.replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s"']*/gi, "$1:");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer <secret>");
  out = out.replace(/(\bx-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/-]{8,}/gi, "$1<secret>");
  out = out.replace(/\b(?:sk|pk|key|token|gh[pousr]|xox[a-z])[-_][A-Za-z0-9_-]{16,}/gi, "<secret>");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]+/gi, "<secret>");
  out = out.replace(/\b[A-Za-z0-9_-]{40,}\b/g, "<secret>");
  return out;
}

export type LogFields = Record<string, string | number | boolean | null>;

export function redactRecord(fields: LogFields, ctx: RedactContext): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = typeof v === "string" ? redactString(v, ctx) : v;
  }
  return out;
}

export interface Logger {
  info(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  setVault(path: string | null): void;
}

export function createLogger(dir: string, home: string): Logger {
  const file = join(dir, "main.log");
  const ctx: RedactContext = { home, vault: null };
  const write = (level: string, event: string, fields: LogFields): void => {
    try {
      mkdirSync(dir, { recursive: true });
      try {
        if (statSync(file).size >= MAX_BYTES) renameSync(file, join(dir, "main.1.log"));
      } catch {
        /* no file yet */
      }
      const rec = { t: new Date().toISOString(), level, event, ...redactRecord(fields, ctx) };
      appendFileSync(file, `${JSON.stringify(rec)}\n`);
    } catch {
      /* logging must never take the app down */
    }
  };
  return {
    info: (event, fields = {}) => {
      write("info", event, fields);
    },
    error: (event, fields = {}) => {
      write("error", event, fields);
    },
    setVault: (p) => {
      ctx.vault = p;
    },
  };
}
