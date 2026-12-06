// `[[` autocomplete (also `![[` for a note embed): typing `[[` opens a list of note titles under the caret; the query is what follows `[[`. Enter or
// Tab inserts `[[ID|title]]` (docs/FORMAT.md 6.3.3) in place of `[[query`, Esc closes the list, a click picks.
//
// IME rule (as everywhere in the editor): nothing opens, closes or re-ranks while a composition is active. The list
// stays as it was, its anchor mapped through the changes; compositionend makes the editor dispatch a refresh, which
// recomputes it from the committed text. Enter, Tab and the arrows belong to the IME while it composes.
import { isImeProcessKey } from "../../ime-key";
import { maybe } from "../../optional-env";
import { StateEffect, StateField, Prec, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, showTooltip, type Tooltip } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { isolateHistory } from "@codemirror/commands";
import { refreshEffect, type PreviewCtx } from "../cm-extensions";
import { insertLinkEdit, type LinkChoice } from "./link-edit";

export interface NoteLinkCompleteOptions {
  /** The notes to offer for what was typed after `[[` (ranked, limited; the app decides which exist). */
  candidates(query: string): LinkChoice[];
  /** Text of the empty state ("No matching notes"). */
  emptyText(): string;
  /** Accessible name of the list. */
  listLabel(): string;
  /** Makes the note a "create" choice stands for (not shown, so the editor keeps its note); resolves to its id. */
  createNote?(title: string): Promise<string | null>;
}

interface Popup {
  /** Position of the opening `[[` (of the `!` before it for a note embed). */
  from: number;
  /** The trigger was `![[`: the pick is written as a note embed `![[ID|title]]`. */
  embed: boolean;
  query: string;
  items: readonly LinkChoice[];
  active: number;
}

const moveEffect = StateEffect.define<number>();
const dismissEffect = StateEffect.define();

const NOT_LINK = new Set(["InlineCode", "FencedCode", "CodeBlock", "HTMLBlock", "CommentBlock"]);
const LIST_ID = "postapad-link-complete";

/** The `[[query` that ends at the caret, or null (escaped, inside code, a `]`, `|` or `#` already typed). */
export function findTrigger(
  state: EditorState,
): { from: number; query: string; embed: boolean } | null {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const before = line.text.slice(0, head - line.from);
  const open = before.lastIndexOf("[[");
  if (open < 0) return null;
  const query = before.slice(open + 2);
  if (/[[\]|#]/.test(query)) return null;
  let slashes = 0;
  while (open - slashes > 0 && before.charAt(open - slashes - 1) === "\\") slashes++;
  if (slashes % 2 === 1) return null;
  for (let n = syntaxTree(state).resolveInner(head, -1); ;) {
    if (NOT_LINK.has(n.name)) return null;
    if (!n.parent) break;
    n = n.parent;
  }
  const embed = slashes === 0 && open > 0 && before.charAt(open - 1) === "!";
  return { from: line.from + (embed ? open - 1 : open), query, embed };
}

export interface NoteLinkComplete {
  extension: Extension;
  isOpen(state: EditorState): boolean;
}

export function noteLinkComplete(ctx: PreviewCtx, opts: NoteLinkCompleteOptions): NoteLinkComplete {
  const field: StateField<Popup | null> = StateField.define<Popup | null>({
    create: () => null,
    update(v, tr) {
      if (tr.effects.some((e) => e.is(dismissEffect))) return null;
      if (ctx.composing || tr.isUserEvent("input.type.compose"))
        return v ? { ...v, from: tr.changes.mapPos(v.from, -1) } : null;
      const sel = tr.state.selection.main;
      if (tr.state.readOnly || !sel.empty) return null;
      let move = 0;
      let forced = false;
      for (const e of tr.effects) {
        if (e.is(moveEffect)) move += e.value;
        if (e.is(refreshEffect)) forced = true;
      }
      if (v && !tr.docChanged && !tr.selection && !move && !forced) return v;
      const trigger = findTrigger(tr.state);
      if (!trigger) return null;
      // A closed list opens only when the user has just typed the second `[`.
      if (!v && !(tr.docChanged && tr.isUserEvent("input.type") && trigger.query === ""))
        return null;
      const same = v !== null && v.from === trigger.from && v.query === trigger.query;
      const items = same ? v.items : opts.candidates(trigger.query);
      const n = items.length;
      const base = same ? v.active : 0;
      return {
        from: trigger.from,
        embed: trigger.embed,
        query: trigger.query,
        items,
        active: n === 0 ? 0 : (((base + move) % n) + n) % n,
      };
    },
    provide: (f) => [
      showTooltip.compute([f], (state): Tooltip | null => {
        const v = state.field(f);
        return v ? { pos: v.from, above: false, strictSide: true, create } : null;
      }),
      EditorView.contentAttributes.compute([f], (state): Record<string, string> => {
        const v = state.field(f);
        return v?.items.length
          ? { "aria-controls": LIST_ID, "aria-activedescendant": `${LIST_ID}-${v.active}` }
          : {};
      }),
    ],
  });

  let creating = false;

  function accept(view: EditorView, index: number): boolean {
    const v = view.state.field(field);
    const choice = v?.items[index];
    if (!v || !choice) return false;
    if (choice.create === true) {
      if (creating || !opts.createNote || choice.title === null) return true;
      creating = true;
      const wanted = choice.title;
      void opts
        .createNote(wanted)
        .then((id) => {
          const now = view.state.field(field, false);
          // The list may have closed or moved on while the note was being made: then nothing is inserted.
          if (id && now?.from === v.from && now.query === v.query)
            insert(view, now, { id, label: wanted, title: wanted });
        })
        .catch((err: unknown) => console.warn("creating a note from the link list failed", err))
        .finally(() => {
          creating = false;
        });
      return true;
    }
    insert(view, v, choice);
    return true;
  }

  function insert(view: EditorView, v: Popup, choice: LinkChoice): void {
    const caret = view.state.selection.main.head;
    const line = view.state.doc.lineAt(caret);
    // `[[|]]` (the closing brackets were typed too): the link replaces them as well.
    const closing = view.state.sliceDoc(caret, caret + 2) === "]]" ? 2 : 0;
    const edit = insertLinkEdit(
      line.text,
      { from: caret - line.from, to: caret - line.from },
      choice,
      { from: v.from - line.from, to: caret + closing - line.from },
    );
    if (v.embed) {
      // `![[query` becomes `![[ID|title]]` (the `!` is part of the replaced range).
      edit.insert = `!${edit.insert}`;
      edit.selFrom = edit.selTo = edit.selFrom + 1;
    }
    view.dispatch({
      changes: { from: line.from + edit.from, to: line.from + edit.to, insert: edit.insert },
      selection: { anchor: line.from + edit.selFrom },
      effects: dismissEffect.of(null),
      annotations: isolateHistory.of("full"),
      userEvent: "input.complete",
      scrollIntoView: true,
    });
  }

  function create(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-note-complete";
    const list = document.createElement("ul");
    list.className = "cm-note-complete-list";
    list.id = LIST_ID;
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", opts.listLabel());
    dom.append(list);
    const render = (state: EditorState) => {
      const v = state.field(field, false);
      list.replaceChildren();
      if (!v) return;
      if (v.items.length === 0) {
        const empty = document.createElement("li");
        empty.className = "cm-note-complete-empty";
        empty.textContent = opts.emptyText();
        list.append(empty);
        return;
      }
      v.items.forEach((item, i) => {
        const li = document.createElement("li");
        li.id = `${LIST_ID}-${i}`;
        li.className = "cm-note-complete-item";
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i === v.active));
        li.dataset.testid = "link-complete-item";
        li.dataset.noteId = item.id;
        if (item.create === true) li.dataset.create = "true";
        li.textContent = item.label;
        // mousedown would move the focus out of the editor and end the `[[query`; the click is the pick.
        li.addEventListener("mousedown", (e) => e.preventDefault());
        li.addEventListener("click", (e) => {
          e.preventDefault();
          accept(view, i);
        });
        list.append(li);
      });
      maybe(list.children[v.active])?.scrollIntoView?.({ block: "nearest" });
    };
    render(view.state);
    return { dom, update: (u: { state: EditorState }) => render(u.state) };
  }

  const keys = EditorView.domEventHandlers({
    keydown(e, view) {
      const v = view.state.field(field, false);
      if (!v || e.isComposing || isImeProcessKey(e) || view.composing) return false;
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      let handled = true;
      if (e.key === "Escape") view.dispatch({ effects: dismissEffect.of(null) });
      else if (v.items.length === 0) handled = false;
      else if (e.key === "ArrowDown") view.dispatch({ effects: moveEffect.of(1) });
      else if (e.key === "ArrowUp") view.dispatch({ effects: moveEffect.of(-1) });
      else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) accept(view, v.active);
      else handled = false;
      if (handled) e.preventDefault();
      return handled;
    },
  });

  return {
    extension: [field, Prec.highest(keys)],
    /** The list is open and has notes to pick: Enter, Tab and the arrows belong to it. */
    isOpen: (state) => (state.field(field, false)?.items.length ?? 0) > 0,
  };
}
