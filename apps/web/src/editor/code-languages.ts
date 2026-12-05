// The languages code highlighting knows (fenced code blocks and code notes). Pure and DOM-free: ids, labels and the
// names people write in a fence (`js`, `py`, `c++`). The parsers themselves are loaded lazily, per language, by
// code-highlight-loaders.ts.

export interface CodeLanguage {
  /** The id written in the `code` frontmatter key by the language picker. */
  id: string;
  /** Display name (a proper noun: not translated). */
  label: string;
  /** Other names that select the same language in a fence or in the `code` key (lower case). */
  aliases: readonly string[];
}

export const CODE_LANGUAGES: readonly CodeLanguage[] = [
  { id: "javascript", label: "JavaScript", aliases: ["js", "jsx", "mjs", "cjs", "node"] },
  { id: "typescript", label: "TypeScript", aliases: ["ts", "tsx", "mts", "cts"] },
  { id: "python", label: "Python", aliases: ["py", "python3", "py3"] },
  { id: "json", label: "JSON", aliases: ["jsonc", "json5"] },
  { id: "css", label: "CSS", aliases: [] },
  { id: "html", label: "HTML", aliases: ["htm", "xhtml", "vue", "svelte"] },
  { id: "markdown", label: "Markdown", aliases: ["md", "mdx"] },
  { id: "rust", label: "Rust", aliases: ["rs"] },
  { id: "shell", label: "Shell", aliases: ["sh", "bash", "zsh", "ksh", "console", "shellscript"] },
  { id: "sql", label: "SQL", aliases: ["mysql", "pgsql", "postgresql", "sqlite"] },
  { id: "yaml", label: "YAML", aliases: ["yml"] },
  { id: "java", label: "Java", aliases: [] },
  { id: "c", label: "C", aliases: ["h"] },
  { id: "cpp", label: "C++", aliases: ["c++", "cc", "cxx", "hpp", "hh", "hxx"] },
];

const byName = new Map<string, CodeLanguage>();
for (const l of CODE_LANGUAGES) {
  byName.set(l.id, l);
  for (const a of l.aliases) byName.set(a, l);
}

/** The language a name or alias stands for (case-insensitive), or null when it is not one we highlight. */
export function findCodeLanguage(name: string | null | undefined): CodeLanguage | null {
  if (!name) return null;
  return byName.get(name.trim().toLowerCase()) ?? null;
}

/**
 * The language word of a fence info string: the first word, with the `{.python .numberLines}` and `{python}`
 * notations of other tools unwrapped. "" when there is none.
 */
export function fenceLanguageWord(info: string): string {
  const first = info.trim().split(/[\s,]+/, 1)[0] ?? "";
  return first.replace(/^\{+/, "").replace(/^\./, "").replace(/\}+$/, "").toLowerCase();
}
