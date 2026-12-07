// Splits `<think>…</think>` blocks (local reasoning models) out of streamed text, also when a tag is cut by a
// chunk border. Pure and synchronous.

export interface ThinkPart {
  type: "text" | "thinking";
  text: string;
}

export interface ThinkSplitter {
  push(text: string): ThinkPart[];
  /** End of stream: releases text held back while it could still have been a tag. */
  flush(): ThinkPart[];
}

const OPEN = "<think>";
const CLOSE = "</think>";

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialTagSuffix(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1);
  for (let n = max; n > 0; n--) if (tag.startsWith(s.slice(s.length - n))) return n;
  return 0;
}

export function createThinkSplitter(): ThinkSplitter {
  let buf = "";
  let inThink = false;
  let trimNext = false;

  const emit = (out: ThinkPart[], type: ThinkPart["type"], raw: string): void => {
    let text = raw;
    if (type === "text" && trimNext) {
      text = text.replace(/^\s+/, "");
      if (text !== "") trimNext = false;
    }
    if (text === "") return;
    const last = out[out.length - 1];
    if (last?.type === type) last.text += text;
    else out.push({ type, text });
  };

  return {
    push(text) {
      buf += text;
      const out: ThinkPart[] = [];
      for (;;) {
        const tag = inThink ? CLOSE : OPEN;
        const i = buf.indexOf(tag);
        if (i >= 0) {
          emit(out, inThink ? "thinking" : "text", buf.slice(0, i));
          buf = buf.slice(i + tag.length);
          inThink = !inThink;
          trimNext = !inThink;
          continue;
        }
        const hold = partialTagSuffix(buf, tag);
        emit(out, inThink ? "thinking" : "text", buf.slice(0, buf.length - hold));
        buf = buf.slice(buf.length - hold);
        return out;
      }
    },
    flush() {
      const out: ThinkPart[] = [];
      emit(out, inThink ? "thinking" : "text", buf);
      buf = "";
      return out;
    },
  };
}

/** Splits a list of chunks as if streamed (convenience for tests and non-streaming replies). */
export function splitThink(chunks: readonly string[]): ThinkPart[] {
  const s = createThinkSplitter();
  const out: ThinkPart[] = [];
  const add = (parts: ThinkPart[]): void => {
    for (const p of parts) {
      const last = out[out.length - 1];
      if (last?.type === p.type) last.text += p.text;
      else out.push({ ...p });
    }
  };
  for (const c of chunks) add(s.push(c));
  add(s.flush());
  return out;
}
