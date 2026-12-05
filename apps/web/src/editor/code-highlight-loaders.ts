// Lazy parser loaders, one per language: every `import()` below becomes its own content-hashed chunk that is
// fetched (same origin, then cached for offline use) only when a note actually shows that language.
import { StreamLanguage } from "@codemirror/language";
import type { Parser } from "@lezer/common";

const LOADERS: Readonly<Record<string, () => Promise<Parser>>> = {
  javascript: async () => (await import("@codemirror/lang-javascript")).jsxLanguage.parser,
  typescript: async () => (await import("@codemirror/lang-javascript")).typescriptLanguage.parser,
  python: async () => (await import("@codemirror/lang-python")).pythonLanguage.parser,
  json: async () => (await import("@codemirror/lang-json")).jsonLanguage.parser,
  css: async () => (await import("@codemirror/lang-css")).cssLanguage.parser,
  html: async () => (await import("@codemirror/lang-html")).htmlLanguage.parser,
  markdown: async () => (await import("@codemirror/lang-markdown")).markdownLanguage.parser,
  rust: async () => (await import("@codemirror/lang-rust")).rustLanguage.parser,
  shell: async () =>
    StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell).parser,
  sql: async () => (await import("@codemirror/lang-sql")).StandardSQL.language.parser,
  yaml: async () => (await import("@codemirror/lang-yaml")).yamlLanguage.parser,
  java: async () => (await import("@codemirror/lang-java")).javaLanguage.parser,
  c: async () => (await import("@codemirror/lang-cpp")).cppLanguage.parser,
  cpp: async () => (await import("@codemirror/lang-cpp")).cppLanguage.parser,
};

const loaded = new Map<string, Parser>();
const loading = new Map<string, Promise<Parser | null>>();

/** The parser of a language id when it has been loaded already. */
export const loadedParser = (id: string): Parser | undefined => loaded.get(id);

/** Load (once) the parser of a language id; null for an unknown id or a failed load (not retried). */
export function loadParser(id: string): Promise<Parser | null> {
  const have = loaded.get(id);
  if (have) return Promise.resolve(have);
  let p = loading.get(id);
  if (!p) {
    const load = LOADERS[id];
    p = load
      ? load().then(
          (parser) => {
            loaded.set(id, parser);
            return parser;
          },
          () => null,
        )
      : Promise.resolve(null);
    loading.set(id, p);
  }
  return p;
}
