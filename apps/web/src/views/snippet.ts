// One formatter for the text of a note line shown in a list (labels, checkboxes, due, backlinks, split):
// pure and DOM-free so callers render the parts as elements or text (never as HTML).
// Note links show their title, links and images their text, emphasis markers are dropped,
// defined labels become label parts and ISO dates become one unbreakable date part.

export type SnippetPartKind = "text" | "strong" | "em" | "del" | "code" | "label" | "date";

export interface SnippetPart {
  kind: SnippetPartKind;
  text: string;
  /** A date part written with a due or start sign before it: shown as the matching icon. */
  sign?: "due" | "start";
  /** A label struck through (resolved): shown as a muted chip. */
  muted?: boolean;
}

const DATE = String.raw`\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?`;
// Order matters: the first alternative that matches at a position wins.
const TOKEN = new RegExp(
  [
    String.raw`\[\[([^\[\]\r\n]+?)\]\]`, // 1 note link
    String.raw`!?\[([^\[\]\r\n]*)\]\([^)\r\n]*\)`, // 2 link or image text
    String.raw`\*\*([^*\r\n]+?)\*\*|__([^_\r\n]+?)__`, // 3, 4 strong
    String.raw`~~([^~\r\n]+?)~~`, // 5 strikethrough
    String.raw`(?<![*\w])\*([^*\s][^*\r\n]*?)\*(?!\*)`, // 6 emphasis
    "`([^`\r\n]+)`", // 7 code
    String.raw`\[([^\[\]\r\n]{1,64})\]`, // 8 bracket label candidate
    String.raw`(?:(📅|🛫)[ \t]*)?(?<![\d-])(${DATE})(?![\d-])`, // 9 sign, 10 date
  ].join("|"),
  "gu",
);

/** The shown title of a note link: `id|Title` shows Title, `Title#heading` and `Title|alias` the part to read. */
function linkText(inner: string): string {
  const bar = inner.indexOf("|");
  if (bar >= 0) {
    const shown = inner.slice(bar + 1).trim();
    return shown !== "" ? shown : inner.slice(0, bar).trim();
  }
  return inner.trim();
}

/**
 * Splits `raw` into display parts. `labelNames` are the defined label names: `[Name]` in the text becomes a
 * label part (other bracket text stays as written). Adjacent plain text is merged.
 */
export function formatSnippet(raw: string, labelNames: readonly string[] = []): SnippetPart[] {
  const labels = new Set(labelNames.map((n) => n.toLowerCase()));
  const out: SnippetPart[] = [];
  const push = (kind: SnippetPartKind, text: string): void => {
    if (text === "") return;
    const last = out[out.length - 1];
    if (kind === "text" && last?.kind === "text") last.text += text;
    else out.push({ kind, text });
  };
  let at = 0;
  for (const m of raw.matchAll(TOKEN)) {
    const from = m.index;
    if (m[8] !== undefined && !labels.has(m[8].trim().toLowerCase())) continue; // plain brackets: leave as text
    push("text", raw.slice(at, from));
    at = from + m[0].length;
    if (m[1] !== undefined) push("text", linkText(m[1]));
    else if (m[2] !== undefined) push("text", m[2]);
    else if (m[3] !== undefined || m[4] !== undefined) push("strong", (m[3] ?? m[4])!);
    else if (m[5] !== undefined) {
      // A resolved label is struck through with its text: keep the label as a (muted) chip, strike the rest.
      for (const inner of formatSnippet(m[5], labelNames)) {
        if (inner.kind === "label") out.push({ ...inner, muted: true });
        else if (inner.kind === "text") push("del", inner.text);
        else out.push(inner);
      }
    } else if (m[6] !== undefined) push("em", m[6]);
    else if (m[7] !== undefined) push("code", m[7]);
    else if (m[8] !== undefined) push("label", m[8].trim());
    else {
      push("date", m[10]!);
      if (m[9] !== undefined) out[out.length - 1]!.sign = m[9] === "📅" ? "due" : "start";
    }
  }
  push("text", raw.slice(at));
  return out;
}

/** The plain text of `raw` as `formatSnippet` shows it (for titles, aria labels and tests). */
export function snippetPlainText(raw: string, labelNames: readonly string[] = []): string {
  return formatSnippet(raw, labelNames)
    .map((p) =>
      p.kind === "label"
        ? `[${p.text}]`
        : p.kind === "date" && p.sign
          ? `${p.sign === "due" ? "📅" : "🛫"} ${p.text}`
          : p.text,
    )
    .join("");
}
