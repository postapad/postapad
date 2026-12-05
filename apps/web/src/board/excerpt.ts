// The text a card shows: the first lines of a note body as plain text (shown only through text nodes).

export const EXCERPT_LINES = 5;
export const EXCERPT_LINE_MAX = 80;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Up to `EXCERPT_LINES` non-empty lines of `body`, skipping a first heading that only repeats the title. */
export function excerptLines(body: string, title: string): string[] {
  const out: string[] = [];
  let first = true;
  for (const raw of body.split(/\r\n|\n|\r/)) {
    const line = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
    if (line === "") continue;
    if (first) {
      first = false;
      if (line.replace(/^#{1,6}\s+/, "").normalize("NFC") === title) continue;
    }
    out.push(cut(line));
    if (out.length === EXCERPT_LINES) break;
  }
  return out;
}

function cut(line: string): string {
  if (line.length <= EXCERPT_LINE_MAX) return line;
  let end = EXCERPT_LINE_MAX;
  const c = line.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // never split a surrogate pair
  return line.slice(0, end) + "…";
}
