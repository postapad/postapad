/**
 * Settings search: which parts of the Settings dialog stay visible for a query. Pure (no DOM), so the rules are
 * unit-tested; `search-dom.ts` reads the dialog into this shape and applies the answer.
 *
 * A panel (one category) holds sections; a section holds items in order. A "unit" (a setting row, a list, a
 * block) and the notes right after it form one group, so a setting and its explanation are shown or hidden
 * together. A "head" (a subheading) owns the groups after it, up to the next head.
 *
 * A group is shown when every query word appears in its own text or in its subheading. Only when no group of
 * the panel matches that way do the category name and the section title count too, so "editor formula" still
 * finds the math setting of the Editor category, while "note" does not list every setting of "Note lists". A head
 * is shown when any group under it is; a section when any of its groups is.
 */

export type SearchItemKind = "unit" | "note" | "head";
export interface SearchItem {
  kind: SearchItemKind;
  text: string;
}
export interface SearchSection {
  title: string;
  items: readonly SearchItem[];
}
export interface SearchPanel {
  label: string;
  sections: readonly SearchSection[];
}
export interface SectionPlan {
  shown: boolean;
  /** One flag per item, same order as the input. */
  items: boolean[];
}
export interface PanelPlan {
  /** Number of groups (a setting with its notes) shown. 0 = the panel has no match. */
  hits: number;
  sections: SectionPlan[];
}

/** Case- and width-insensitive form used for matching (NFKC folds full-width letters and compatibility jamo). */
export function foldText(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
}

/** The query split into folded words; empty when the query has nothing to search for. */
export function queryTerms(query: string): string[] {
  return foldText(query)
    .split(" ")
    .filter((w) => w !== "");
}

const hasAll = (hay: string, terms: readonly string[]): boolean =>
  terms.every((w) => hay.includes(w));

export function planPanel(panel: SearchPanel, terms: readonly string[]): PanelPlan {
  const own = planWith(panel, terms, false);
  return own.hits > 0 ? own : planWith(panel, terms, true);
}

/** `names`: the category name and the section titles count as part of every group's text. */
function planWith(panel: SearchPanel, terms: readonly string[], names: boolean): PanelPlan {
  const label = names ? foldText(panel.label) : "";
  let hits = 0;
  const sections = panel.sections.map((sec): SectionPlan => {
    const title = names ? foldText(sec.title) : "";
    const items = sec.items.map(() => false);
    let head = "";
    let headIdx = -1;
    let i = 0;
    while (i < sec.items.length) {
      const item = sec.items[i];
      if (item === undefined) break;
      if (item.kind === "head") {
        head = foldText(item.text);
        headIdx = i;
        i++;
        continue;
      }
      // One group: this item and the notes that follow it.
      const start = i;
      let text = item.text;
      i++;
      for (let next = sec.items[i]; next?.kind === "note"; next = sec.items[++i]) {
        text += ` ${next.text}`;
      }
      const hay = `${label} ${title} ${head} ${foldText(text)}`;
      if (!hasAll(hay, terms)) continue;
      hits++;
      for (let k = start; k < i; k++) items[k] = true;
      if (headIdx >= 0) items[headIdx] = true;
    }
    return { shown: items.some(Boolean), items };
  });
  return { hits, sections };
}

/** Where each folded query word occurs in `text` (start, end), for highlighting. Overlaps are merged. Nothing is
 * reported when folding changes the length, so offsets always stay valid for the original string. */
export function matchRanges(text: string, terms: readonly string[]): [number, number][] {
  const lower = text.normalize("NFKC").toLowerCase();
  if (lower.length !== text.length) return [];
  const found: [number, number][] = [];
  for (const w of terms) {
    if (w === "") continue;
    for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + w.length)) {
      found.push([at, at + w.length]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of found) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}
