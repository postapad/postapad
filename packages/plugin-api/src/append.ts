// The pure rules of `notes.append` and of idempotency keys (docs/INBOX.md is the contract; docs/PLUGINS.md lists them).
// The app and the fake host share this code, so both write the same bytes.

/** Largest `text` of one append, in characters. */
export const MAX_APPEND_CHARS = 262_144;

const KEY_RE = /^[A-Za-z0-9:._-]{1,128}$/;

/** An idempotency `key`: 1-128 characters of `A-Z a-z 0-9 : . _ -`. */
export function isIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && KEY_RE.test(value);
}

/** The text of an append: 1-262,144 characters, no NUL. */
export function isAppendText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_APPEND_CHARS &&
    !value.includes("\u0000")
  );
}

/** The note's line ending: the first line ending in the text (LF when there is none). */
export function lineEndingOf(text: string): "\n" | "\r\n" | "\r" {
  const m = /\r\n|\n|\r/.exec(text);
  return m ? (m[0] as "\n" | "\r\n" | "\r") : "\n";
}

/** The text after the frontmatter block, or the whole text when it does not start with one. */
function bodyOf(text: string): string {
  const open = /^---(\r\n|\n|\r)/.exec(text);
  if (!open) return text;
  const re = /(?:^|\r\n|\n|\r)---(?:\r\n|\n|\r|$)/g;
  re.lastIndex = open[0].length - open[1]!.length;
  const close = re.exec(text);
  return close ? text.slice(close.index + close[0].length) : text;
}

/** The block of an append: `text` with its line breaks changed to `eol`, and a final line break. */
export function appendBlockOf(text: string, eol: string): string {
  const block = text.replace(/\r\n|\n|\r/g, eol);
  return block.endsWith(eol) ? block : block + eol;
}

/**
 * The separator and the block that `notes.append` adds after `old`. A line break if the note does not end with one,
 * then one empty line unless the body is empty or already ends with an empty line.
 */
export function appendParts(old: string, text: string): { separator: string; block: string } {
  const eol = lineEndingOf(old);
  let separator = "";
  if (old !== "" && !/(\r\n|\n|\r)$/.test(old)) separator += eol;
  const joined = old + separator;
  const body = bodyOf(old);
  const bodyEmpty = body.trim() === "";
  const endsEmpty = joined === "" || /(\r\n|\n|\r)$/.test(joined.replace(/(\r\n|\n|\r)$/, ""));
  if (!bodyEmpty && !endsEmpty) separator += eol;
  return { separator, block: appendBlockOf(text, eol) };
}

/** `old + separator + block`; nothing of `old` changes. */
export function appendToText(old: string, text: string): string {
  const { separator, block } = appendParts(old, text);
  return old + separator + block;
}

/**
 * Whether `text` already ends with the separator and block `appendParts(before, add)` would add to a note that read
 * `before`, for the retry of an interrupted keyed append.
 */
export function endsWithAppend(text: string, before: string, add: string): boolean {
  return text === appendToText(before, add);
}

/** Length of the note's body (the text after the frontmatter): what `appendWritten` counts, so a save that only changes the frontmatter does not matter. */
export function appendBodyLength(text: string): number {
  return bodyOf(text).length;
}

/** Whether the note starts with a closed frontmatter block: the state `appendWritten` must find again before the tail. */
export function appendHasFrontmatter(text: string): boolean {
  return bodyOf(text) !== text;
}

/**
 * Whether an append of `tail` (separator and block) to a note whose body was `beforeBodyLength` characters long (see
 * `appendBodyLength`) has been written: the text ends with the tail and what comes before it has a body of exactly
 * that length. The frontmatter is ignored, because a save may add or reformat its `updated` line; an earlier identical
 * block does not count.
 *
 * The body is measured on the text without the tail, never on the whole text: a note whose first line is `---` but
 * whose frontmatter was never closed has no frontmatter until the appended block brings a `---` line, and measuring
 * after the write would then cut the block's own start off the body. `hadFrontmatter` (`appendHasFrontmatter` of the
 * note before the append) must match on the text before the tail, so a note that ends with the tail's text by
 * itself (its closing `---` line followed by a body equal to the block) is not taken for a finished append.
 */
export function appendWritten(
  text: string,
  beforeBodyLength: number,
  tail: string,
  hadFrontmatter?: boolean,
): boolean {
  if (!text.endsWith(tail)) return false;
  const head = text.slice(0, text.length - tail.length);
  // A head that does not end with a line break needed a separator first, so a real tail starts with a line break and
  // has more after it. A lone line break after a head like that is the old note's own final line break (a frontmatter
  // only note), not an append.
  if (head !== "" && !/(\r\n|\n|\r)$/.test(head)) {
    const lead = /^(\r\n|\n|\r)/.exec(tail);
    if (!lead || tail.length === lead[0].length) return false;
  }
  if (hadFrontmatter !== undefined && appendHasFrontmatter(head) !== hadFrontmatter) return false;
  return bodyOf(head).length === beforeBodyLength;
}
