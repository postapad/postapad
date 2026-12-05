// The comma separated topic field: which topic is being typed at the caret, and the text after picking one.
import { topicKey } from "@postapad/core";

export interface TopicToken {
  /** Start and end (exclusive) of the comma separated segment around the caret. */
  from: number;
  to: number;
  /** The segment, trimmed. */
  query: string;
  /** Keys of the other topics already in the field. */
  others: Set<string>;
}

/** The segment of `value` the caret (`pos`) is in. */
export function tokenAt(value: string, pos: number): TopicToken {
  const at = Math.max(0, Math.min(pos, value.length));
  const from = value.lastIndexOf(",", at - 1) + 1;
  const next = value.indexOf(",", at);
  const to = next < 0 ? value.length : next;
  const others = new Set<string>();
  value.split(",").forEach((seg, i, all) => {
    const start = all.slice(0, i).reduce((n, s) => n + s.length + 1, 0);
    if (start === from) return;
    const k = topicKey(seg);
    if (k !== "") others.add(k);
  });
  return { from, to, query: value.slice(from, to).trim(), others };
}

/** `value` with the segment replaced by `label`; returns the new text and caret (after ", "). */
export function replaceToken(
  value: string,
  tok: TopicToken,
  label: string,
): { text: string; caret: number } {
  const lead = tok.from === 0 ? "" : " ";
  const before = value.slice(0, tok.from) + lead + label;
  const after = value.slice(tok.to).replace(/^[ \t]*/, "");
  const text =
    after === "" ? `${before}, ` : `${before}${after.startsWith(",") ? "" : ", "}${after}`;
  const caret = after === "" ? before.length + 2 : before.length + (after.startsWith(",") ? 1 : 2);
  return { text, caret };
}
