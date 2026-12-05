// "Convert title link to ID link": `[[title]]` becomes `[[ID|title]]` when the title names exactly one note
// (docs/FORMAT.md 6.3.3). Explicit commands only; each is one undo step. A title shared by several notes opens the
// note picker so the user decides; a title that names no note, or only a note in the Trash, is left as it is.
import { t } from "../../i18n";
import { resolveLink } from "../../notes";
import { showToast } from "../../shell/toast";
import type { EditorAdapter } from "../adapter";
import { canLink } from "./app-links";
import { convertEdit, isUlid, titleLinksIn, type TitleLink } from "./link-texts";
import { pickNote } from "./picker-ui";

/** Whether the text has a title link, or one at the caret. */
export function hasTitleLink(ed: EditorAdapter | null, atCaret: boolean): boolean {
  if (!canLink(ed)) return false;
  const links = titleLinksIn(ed.getLineView());
  if (!atCaret) return links.length > 0;
  const at = ed.getSelection().to;
  return links.some((l) => l.from <= at && at <= l.to);
}

const linkAtCaret = (links: TitleLink[], at: number): TitleLink | undefined =>
  links.find((l) => l.from < at && at < l.to) ?? links.find((l) => l.from <= at && at <= l.to);

/** Convert the title link at the caret, or every title link of the note. */
export async function runConvertTitleLinks(ed: EditorAdapter, all: boolean): Promise<void> {
  if (!canLink(ed)) return;
  if (ed.isComposing()) await ed.commitComposition();
  const text = ed.getLineView();
  const caret = ed.getSelection().to;
  const found = titleLinksIn(text);
  const chosen = all ? found : [linkAtCaret(found, caret)].filter((l) => l !== undefined);
  if (chosen.length === 0) {
    showToast(
      all
        ? t("link.convert.none", "This note has no title links.")
        : t("link.convert.noneAtCaret", "The caret is not in a title link."),
    );
    return;
  }
  const items: Array<{ link: TitleLink; id: string }> = [];
  let skipped = 0;
  let asking = true;
  for (const link of chosen) {
    const found = resolveLink({ kind: "title", title: link.title });
    const key = found.keys[0];
    if (found.state === "ok" && key !== undefined && isUlid(key)) {
      items.push({ link, id: key });
    } else if (found.state === "ambiguous" && asking) {
      const choice = await pickNote();
      if (choice) items.push({ link, id: choice.id });
      else {
        asking = false; // cancelled: no more questions, the rest stays as it is
        skipped++;
      }
    } else skipped++;
  }
  ed.focus();
  if (ed.getLineView() !== text) {
    showToast(t("link.convert.changed", "The note changed meanwhile. Nothing was converted."));
    return;
  }
  const edit = convertEdit(text, items, caret);
  if (edit) ed.applyEdit(edit);
  const done = items.length;
  showToast(
    done > 0
      ? skipped > 0
        ? t(
            "link.convert.doneSome",
            "Converted {n} title links to ID links; {m} left as they are.",
            {
              n: done,
              m: skipped,
            },
          )
        : t("link.convert.done", "Converted {n} title links to ID links.", { n: done })
      : t(
          "link.convert.nothing",
          "No title link was converted: the title names no note, or only a note in the Trash.",
        ),
    undefined,
    4000,
  );
}
