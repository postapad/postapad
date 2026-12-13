/**
 * Applies a settings search to the dialog's panels. Every category panel is mounted (inactive ones are only
 * `hidden`), so all of them can be read. Rows that do not match get `data-search-miss` (hidden by CSS while a
 * search is on); the attribute is not a Preact prop, so re-renders keep it, and the dialog re-applies the search
 * when a section's content changes.
 */
import { matchRanges, planPanel, queryTerms, type SearchItem, type SearchSection } from "./search";

const MISS = "data-search-miss";
const HIGHLIGHT = "settings-search-hit"; // a CSS highlight name (per document), not a store

const skipped = (el: Element): boolean =>
  el.hasAttribute("hidden") || el.tagName === "svg" || el.tagName === "TEMPLATE";

/** Visible text of an element (text nodes joined with spaces, so option names stay separate words), plus the
 * placeholders and accessible names of its controls. */
function textOf(root: Element): string {
  const parts: string[] = [];
  const walk = (el: Element) => {
    if (skipped(el)) return;
    for (const a of ["aria-label", "placeholder", "title"]) {
      const v = el.getAttribute(a);
      if (v) parts.push(v);
    }
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) parts.push(node.nodeValue ?? "");
      else if (node instanceof Element) walk(node);
    }
  };
  walk(root);
  return parts.join(" ");
}

/** A note, and a dependent setting (`settings-row--sub`, e.g. one that is only usable when the row above is on),
 * stay with the setting before them. */
const kindOf = (el: Element): SearchItem["kind"] =>
  /^H[4-6]$/.test(el.tagName) || el.classList.contains("settings-subhead")
    ? "head"
    : el.classList.contains("settings-note") || el.classList.contains("settings-row--sub")
      ? "note"
      : "unit";

interface ReadSection {
  el: Element;
  model: SearchSection;
  itemEls: Element[];
}

/** A panel's sections. A child that is not a `<section>` counts as a section of one item (itself). */
function readPanel(panel: Element): ReadSection[] {
  const out: ReadSection[] = [];
  for (const child of panel.children) {
    if (child.tagName !== "SECTION") {
      out.push({
        el: child,
        model: { title: "", items: [{ kind: "unit", text: textOf(child) }] },
        itemEls: [child],
      });
      continue;
    }
    let title = "";
    const items: SearchItem[] = [];
    const itemEls: Element[] = [];
    for (const el of child.children) {
      if (title === "" && /^H[23]$/.test(el.tagName)) {
        title = textOf(el);
        continue;
      }
      items.push({ kind: kindOf(el), text: textOf(el) });
      itemEls.push(el);
    }
    out.push({ el: child, model: { title, items }, itemEls });
  }
  return out;
}

const setMiss = (el: Element, miss: boolean) => {
  if (miss) el.setAttribute(MISS, "");
  else el.removeAttribute(MISS);
};

function highlightApi(): { set: (r: Range[]) => void; clear: () => void } | null {
  if (typeof Highlight !== "function" || typeof CSS === "undefined" || !("highlights" in CSS)) {
    return null;
  }
  return {
    set: (ranges) => CSS.highlights.set(HIGHLIGHT, new Highlight(...ranges)),
    clear: () => CSS.highlights.delete(HIGHLIGHT),
  };
}

/** Text ranges of the query words in the shown parts of a panel (not inside selects: options cannot be marked). */
function collectRanges(panel: Element, terms: readonly string[], out: Range[]) {
  const walk = (el: Element) => {
    if (skipped(el) || el.hasAttribute(MISS) || el.tagName === "SELECT") return;
    for (const node of el.childNodes) {
      if (node instanceof Element) walk(node);
      else if (node.nodeType === Node.TEXT_NODE) {
        for (const [a, b] of matchRanges(node.nodeValue ?? "", terms)) {
          const r = document.createRange();
          r.setStart(node, a);
          r.setEnd(node, b);
          out.push(r);
        }
      }
    }
  };
  // Start below the panel: it may still carry `hidden` until the dialog re-renders with the new matches.
  for (const child of panel.children) walk(child);
}

/** Labels of the panels by their `data-cat` id. */
export type PanelLabels = ReadonlyMap<string, string>;

/**
 * Shows only what matches `query` in the panels under `root` (elements with `data-cat`). Returns the number of
 * matches per category id; an empty query clears the search and returns an empty map.
 */
export function applySettingsSearch(
  root: Element,
  query: string,
  labels: PanelLabels,
): Map<string, number> {
  const terms = queryTerms(query);
  const hits = new Map<string, number>();
  if (terms.length === 0) {
    clearSettingsSearch(root);
    return hits;
  }
  const hl = highlightApi();
  const ranges: Range[] = [];
  for (const panel of root.querySelectorAll("[data-cat]")) {
    const id = panel.getAttribute("data-cat") ?? "";
    const sections = readPanel(panel);
    const plan = planPanel(
      { label: labels.get(id) ?? "", sections: sections.map((s) => s.model) },
      terms,
    );
    sections.forEach((s, si) => {
      const p = plan.sections[si];
      setMiss(s.el, !p?.shown);
      s.itemEls.forEach((el, ii) => setMiss(el, !p?.items[ii]));
    });
    hits.set(id, plan.hits);
    if (plan.hits > 0 && hl) collectRanges(panel, terms, ranges);
  }
  if (hl) {
    if (ranges.length > 0) hl.set(ranges);
    else hl.clear();
  }
  return hits;
}

export function clearSettingsSearch(root: Element | null) {
  if (root) for (const el of root.querySelectorAll(`[${MISS}]`)) el.removeAttribute(MISS);
  highlightApi()?.clear();
}
