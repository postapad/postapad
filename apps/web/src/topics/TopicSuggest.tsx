// Suggestions under a comma separated topic input: existing topics to pick (most used first, near-duplicates of
// what is being typed included) and a "Create" row for a new one. The input itself is not replaced; this attaches
// to it, so the field keeps its own focus and save behaviour. While an IME composition runs the list is left
// alone (and Enter/arrows are not taken); it is recomputed when the composition ends.
import { isImeProcessKey } from "../ime-key";
import { useEffect, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { suggestTopics, topicExists, topicKey, type TopicSuggestion } from "@postapad/core";
import { t } from "../i18n";
import { topicsInUse } from "./topics";
import { replaceToken, tokenAt, type TopicToken } from "./topicToken";

interface Props {
  input: RefObject<HTMLInputElement>;
  /** The note being edited: its own topics are not offered to itself. */
  noteId: string;
  id: string;
}

interface Row {
  label: string;
  /** `null` for the "Create" row. */
  match: TopicSuggestion | null;
}

const kindHint = (s: TopicSuggestion): string =>
  s.kind === "similar" || s.kind === "abbreviation" ? t("topics.similar", "similar") : "";

export function TopicSuggest({ input, noteId, id }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    let composing = false;
    let token: TopicToken = tokenAt(el.value, el.selectionStart ?? el.value.length);
    let current: Row[] = [];
    let cursor = -1;
    let shown = false as boolean;

    const set = (nextRows: Row[], nextOpen: boolean, nextActive: number) => {
      current = nextRows;
      shown = nextOpen && nextRows.length > 0;
      cursor = shown ? nextActive : -1;
      setRows(nextRows);
      setOpen(shown);
      setActive(cursor);
    };
    const refresh = () => {
      if (el.disabled) {
        set([], false, -1);
        return;
      }
      token = tokenAt(el.value, el.selectionStart ?? el.value.length);
      const topics = topicsInUse(noteId);
      const list: Row[] = suggestTopics(token.query, topics, { exclude: token.others }).map(
        (m) => ({
          label: m.label,
          match: m,
        }),
      );
      const typed = topicKey(token.query);
      if (typed !== "" && !topicExists(token.query, topics) && !token.others.has(typed)) {
        list.push({ label: token.query, match: null });
      }
      set(list, document.activeElement === el, -1);
    };
    const pick = (row: Row) => {
      const next = replaceToken(el.value, token, row.label);
      el.value = next.text;
      el.setSelectionRange(next.caret, next.caret);
      // The field saves on "change"; picking is a finished edit.
      el.dispatchEvent(new Event("change", { bubbles: true }));
      refresh();
    };

    const onInput = () => {
      if (!composing) refresh();
    };
    const onStart = () => {
      composing = true;
    };
    const onEnd = () => {
      composing = false;
      refresh();
    };
    const onFocus = () => refresh();
    const onBlur = () => set([], false, -1);
    const onMove = () => {
      if (!composing) refresh();
    };
    // Caret moves only: the keys that drive the list itself must not rebuild it.
    const onKeyUp = (e: KeyboardEvent) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) onMove();
    };
    const onKey = (e: KeyboardEvent) => {
      if (composing || e.isComposing || isImeProcessKey(e)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!shown) {
          refresh();
          if (!(shown as boolean)) return;
        }
        e.preventDefault();
        const n = current.length;
        const next = e.key === "ArrowDown" ? (cursor + 1) % n : (cursor - 1 + n) % n;
        set(current, true, next);
      } else if (e.key === "Enter" && shown && cursor >= 0) {
        e.preventDefault();
        pick(current[cursor]!);
      } else if (e.key === "Escape" && shown) {
        e.preventDefault();
        e.stopPropagation();
        set(current, false, -1);
      }
    };
    const onPick = (e: Event) => {
      const n = (e as CustomEvent<number>).detail;
      const row = current[n];
      if (row) pick(row);
    };

    el.addEventListener("input", onInput);
    el.addEventListener("compositionstart", onStart);
    el.addEventListener("compositionend", onEnd);
    el.addEventListener("focus", onFocus);
    el.addEventListener("blur", onBlur);
    el.addEventListener("click", onMove);
    el.addEventListener("keyup", onKeyUp);
    el.addEventListener("keydown", onKey);
    el.addEventListener("topic-pick", onPick);
    return () => {
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionstart", onStart);
      el.removeEventListener("compositionend", onEnd);
      el.removeEventListener("focus", onFocus);
      el.removeEventListener("blur", onBlur);
      el.removeEventListener("click", onMove);
      el.removeEventListener("keyup", onKeyUp);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("topic-pick", onPick);
    };
  }, [input, noteId]);

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.setAttribute("role", "combobox");
    el.setAttribute("aria-autocomplete", "list");
    el.setAttribute("aria-controls", `${id}-list`);
    el.setAttribute("aria-expanded", String(open));
    if (open && active >= 0) el.setAttribute("aria-activedescendant", `${id}-opt-${active}`);
    else el.removeAttribute("aria-activedescendant");
  }, [input, id, open, active]);

  if (!open) return null;
  return (
    <ul class="topic-suggest" id={`${id}-list`} role="listbox" data-testid="topic-suggest">
      {rows.map((r, i) => (
        <li
          key={`${r.match ? "m" : "c"}:${r.label}`}
          id={`${id}-opt-${i}`}
          role="option"
          aria-selected={i === active}
          class={`topic-suggest-row${r.match ? "" : " topic-suggest-row--new"}`}
          data-testid={r.match ? "topic-suggest-option" : "topic-suggest-create"}
          // mousedown keeps the focus (and the caret) in the input
          onMouseDown={(e) => {
            e.preventDefault();
            input.current?.dispatchEvent(new CustomEvent("topic-pick", { detail: i }));
          }}
        >
          {r.match ? (
            <>
              <span class="topic-suggest-label">{r.label}</span>
              <span class="topic-suggest-meta">
                {kindHint(r.match)} {r.match.count}
              </span>
            </>
          ) : (
            <span class="topic-suggest-label">
              {t("topics.create", 'Create "{name}"', { name: r.label })}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
