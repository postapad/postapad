// Pure planner of "Split into notes": which parts of a note become notes of their own, what each new note holds and
// what the parent reads afterwards. Nothing is read or written here (the command in notes/split-command.ts does that).
// The parent keeps its text outside the picked parts, and each picked part is replaced by one embed (or link) line, so
// the flattened parent reads like the original (docs/FORMAT.md 6.6).
import {
  findLabelMatches,
  findLinks,
  formatNoteLink,
  noteLocalLabels,
  noteOutline,
  parseNote,
} from "@postapad/core";
import { linksOf } from "../../editor/links/link-texts";
import { splitByHeadings, type Part } from "./model";

/** One part that becomes a note. */
export interface PlannedChild {
  /** Index into `SplitPlan.parts`. */
  readonly index: number;
  /** The heading text (the new note's title comes from its heading line). */
  readonly title: string;
  /** The text of the new note after its frontmatter: the part without its trailing blank lines. */
  readonly body: string;
  /** Local labels of the parent that the part uses (the child gets them as its `labels` key). */
  readonly labels: string[];
  /** Attachment names the part embeds (`![[a.txt]]`), copied to the new note. */
  readonly attachments: string[];
}

export interface SplitPlan {
  readonly head: string;
  readonly parts: readonly Part[];
  readonly level: number;
  readonly levels: readonly number[];
  /** Parts that can become notes: the headings of the cut level. */
  readonly candidates: readonly number[];
  readonly children: readonly PlannedChild[];
}

const TRAIL = /(?:\r?\n)+$/;

/** The part text without its trailing blank lines (one line ending is kept when there were any) and those lines. */
function trimTrail(text: string): { body: string; trail: string } {
  const m = TRAIL.exec(text);
  if (!m) return { body: text, trail: "" };
  const first = /^\r?\n/.exec(m[0])![0];
  return { body: text.slice(0, m.index) + first, trail: m[0] };
}

/**
 * Plans a split of `text` at heading `level` (0: the shallowest level the note has). `picked` are part indexes;
 * without it every heading part of the cut level is split. Headings inside code fences are never cut points.
 */
export function planSplit(text: string, level = 0, picked?: readonly number[]): SplitPlan {
  const r = splitByHeadings(text, level);
  const candidates = r.parts.flatMap((p, i) => (p.level === r.level ? [i] : []));
  const use = new Set((picked ?? candidates).filter((i) => candidates.includes(i)));
  const local = noteLocalLabels(parseNote(text).metadata.known);
  const children: PlannedChild[] = [];
  r.parts.forEach((p, index) => {
    if (!use.has(index)) return;
    const { body } = trimTrail(p.text);
    const labels = [
      ...new Set(findLabelMatches(body, local).map((m) => m.name.normalize("NFC"))),
    ].filter((n) => local.includes(n));
    const attachments = [...new Set(findLinks(body).embeds.map((e) => e.name))];
    children.push({ index, title: p.title, body, labels, attachments });
  });
  return {
    head: r.head,
    parts: r.parts,
    level: r.level,
    levels: r.levels,
    candidates,
    children,
  };
}

/** The line that stands for a moved part: `![[ID|title]]` (inline) or `[[ID|title]]` (link). */
export function partLine(id: string, title: string, mode: "inline" | "link"): string {
  const link = formatNoteLink(id, { text: title === "" ? null : title });
  return mode === "inline" ? `!${link}` : link;
}

/** The parent's new text: each planned part replaced by its line, everything else untouched. `ids` match `children`. */
export function parentAfterSplit(
  plan: SplitPlan,
  ids: readonly string[],
  mode: "inline" | "link",
): string {
  const byIndex = new Map(plan.children.map((c, i) => [c.index, ids[i]!] as const));
  const out = plan.parts.map((p, i) => {
    const id = byIndex.get(i);
    if (id === undefined) return p.text;
    const { trail } = trimTrail(p.text);
    const eol = /\r?\n/.exec(p.text)?.[0] ?? "\n";
    const child = plan.children.find((c) => c.index === i)!;
    return (
      partLine(id, child.title, mode) + (trail !== "" ? trail : p.text.endsWith(eol) ? eol : "")
    );
  });
  return plan.head + out.join("");
}

/**
 * The headings of the original note that moved into a new note, by anchor (NFC): `[[PARENT#anchor]]` found the
 * section there, and now finds it in the new note with the id `ids[i]` (matching `plan.children`). The first heading
 * of an anchor wins, like the section rule of an embed (FORMAT.md 6.6).
 */
export function movedAnchors(
  original: string,
  plan: SplitPlan,
  ids: readonly string[],
): Map<string, string> {
  const owner: { from: number; to: number; id: string }[] = [];
  let at = plan.head.length;
  const byIndex = new Map(plan.children.map((c, i) => [c.index, ids[i]!] as const));
  plan.parts.forEach((p, i) => {
    const id = byIndex.get(i);
    if (id !== undefined) owner.push({ from: at, to: at + p.text.length, id });
    at += p.text.length;
  });
  const out = new Map<string, string>();
  const seen = new Set<string>();
  for (const h of noteOutline(original)) {
    const key = h.anchor.normalize("NFC");
    if (seen.has(key)) continue;
    seen.add(key); // the first heading of an anchor decides, whether or not it moved
    const o = owner.find((x) => h.from >= x.from && h.from < x.to);
    if (o) out.set(key, o.id);
  }
  return out;
}

/**
 * Points the anchor links `[[PARENT#Heading]]` of `text` at the new notes the headings moved to. Only the id inside
 * each rewritten link changes (anchor and text stay), the rest of the note stays byte for byte.
 */
export function repointLinks(
  text: string,
  parent: string,
  moved: ReadonlyMap<string, string>,
): { text: string; count: number } {
  const key = parent.toUpperCase();
  let out = text;
  let count = 0;
  const links = linksOf(text);
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i]!;
    if (l.target.kind !== "id" || l.target.id.toUpperCase() !== key || l.anchor === null) continue;
    const to = moved.get(l.anchor.normalize("NFC"));
    if (to === undefined) continue;
    const raw = text.slice(l.from, l.to);
    const m = /[0-9A-HJKMNP-TV-Z]{26}/i.exec(raw);
    if (m === null) continue;
    const hit = m[0];
    if (hit.toUpperCase() !== key) continue;
    const id = hit === hit.toLowerCase() ? to.toLowerCase() : to.toUpperCase();
    out = out.slice(0, l.from + m.index) + id + out.slice(l.from + m.index + hit.length);
    count++;
  }
  return { text: out, count };
}
