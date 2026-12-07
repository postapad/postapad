// Split/merge view of one note: its text shown as parts by heading, or merged back into one text. Read-only;
// nothing is written, so the note file is untouched.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { selectedId } from "../../notes/store";
import { Snippet } from "../SnippetText";
import { mergeParts } from "./model";
import {
  followNotes,
  getSplitState,
  setSplitLevel,
  setSplitMode,
  showSplit,
  subscribeSplit,
} from "./store";

/** The text of a part line by line, each line shown as the other lists show a note line. */
function SplitText({ text, testid }: { text: string; testid?: string }) {
  return (
    <pre class="split-text" data-testid={testid}>
      {text.split("\n").map((line, i) => (
        <span key={i}>
          {i > 0 && "\n"}
          <Snippet text={line} plain />
        </span>
      ))}
    </pre>
  );
}

export function SplitView() {
  useLang();
  const [, tick] = useState(0);
  useEffect(() => {
    const off = subscribeSplit(() => tick((n) => n + 1));
    tick((n) => n + 1); // the state may have changed between the first render and this subscription
    if (getSplitState().noteId === null) void showSplit(selectedId());
    const stop = followNotes();
    return () => {
      off();
      stop();
    };
  }, []);
  const s = getSplitState();
  const name = s.untitled ? t("sidebar.untitled", "Untitled") : s.title;

  if (s.noteId === null)
    return (
      <p class="views-empty" data-testid="split-none">
        {t("split.none", "Open a note, then open this view to see it split by heading.")}
      </p>
    );
  if (s.failed)
    return <p class="views-empty">{t("split.failed", "The note could not be read.")}</p>;
  if (!s.result) return <p class="views-empty">{t("views.loading", "Reading notes...")}</p>;
  const { parts, levels, level } = s.result;

  return (
    <div class="split" data-testid="split-view" data-mode={s.mode}>
      <h3 class="views-group-title" data-testid="split-title">
        {name}
      </h3>
      <div class="views-filters">
        <div role="group" aria-label={t("split.mode", "Display")} class="views-tabs">
          <button
            type="button"
            class="view-tab"
            data-testid="split-mode-split"
            aria-pressed={s.mode === "split"}
            onClick={() => setSplitMode("split")}
          >
            {t("split.split", "Split")}
          </button>
          <button
            type="button"
            class="view-tab"
            data-testid="split-mode-merged"
            aria-pressed={s.mode === "merged"}
            onClick={() => setSplitMode("merged")}
          >
            {t("split.merged", "Merged")}
          </button>
        </div>
        <label>
          {t("split.level", "Split at heading level")}{" "}
          <select
            data-testid="split-level"
            value={String(level)}
            disabled={levels.length === 0}
            onChange={(e) => setSplitLevel(Number(e.currentTarget.value))}
          >
            {(levels.length ? [1, 2, 3, 4, 5, 6] : [1]).map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <span class="views-count" data-testid="split-count">
          {parts.length === 1
            ? t("split.count.one", "1 part")
            : t("split.count", "{count} parts", { count: parts.length })}
        </span>
      </div>
      <p class="views-empty">
        {t("split.readonly", "This is a view only: the note itself is not changed.")}
      </p>
      {s.mode === "merged" ? (
        <SplitText text={mergeParts(parts)} testid="split-merged" />
      ) : (
        <ol class="split-parts">
          {parts.map((p, i) => (
            <li key={i} class="split-part" data-testid="split-part">
              <h4 class="split-part-title">
                {p.level === 0 ? t("split.intro", "(before the first heading)") : p.title || "#"}
              </h4>
              <SplitText text={p.text} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
