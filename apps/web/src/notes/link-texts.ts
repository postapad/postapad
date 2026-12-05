// "Update link texts" (docs/FORMAT.md 6.3.4). A link's text is kept as written when its note is renamed, so links
// made before a rename still show the old title. This module remembers, for the notes the user renamed in this
// session, the titles they had, and on request rewrites those display texts in the notes that link to them. It never
// runs by itself: a rename only offers it (a toast), and the rewrite happens after the user confirms. Each note is
// saved like any other save (its `updated` changes, and a note that changed meanwhile is skipped).
import { formatDateTime, updateMetadata } from "@postapad/core";
import { rewriteLinkTexts } from "../editor/links/link-texts";
import { backlinksOf } from "./backlinks";
import {
  canWrite,
  flushPending,
  getEntry,
  readNote,
  saveText,
  selectedId,
  subscribeNotes,
} from "./store";

/** A note that would be rewritten. */
export interface LinkTextTarget {
  id: string;
  title: string;
  count: number;
}

/** What an update would do for one renamed note. */
export interface LinkTextPlan {
  /** The renamed note and its title now. */
  id: string;
  title: string;
  /** The titles whose links are updated. */
  olds: string[];
  notes: LinkTextTarget[];
}

export interface LinkTextResult {
  notes: number;
  links: number;
  /** Notes left as they were: changed meanwhile, or not writable. */
  skipped: number;
}

const titleOf = (id: string): string | null => {
  const e = getEntry(id);
  return e ? (e.untitled ? "" : e.title) : null;
};

/** Title of each note the user had open, as of its last quiet moment. */
const baseline = new Map<string, string>();
/** Titles a renamed note had, whose links may still show them. */
const olds = new Map<string, Set<string>>();
let timer: ReturnType<typeof setTimeout> | undefined;
let lastSelected: string | null = null;
let offer: ((plan: LinkTextPlan) => void) | null = null;

/** The rename offer: called with the plan when a renamed note has links to update. */
export function setLinkTextOffer(fn: ((plan: LinkTextPlan) => void) | null): void {
  offer = fn;
}

/** The note settled on a title: remember the one it had before, and offer the update when links show it. */
async function settle(id: string, offerIt = true): Promise<void> {
  const now = titleOf(id);
  const before = baseline.get(id);
  if (now === null || before === undefined || now === before) return;
  baseline.set(id, now);
  const set = olds.get(id) ?? new Set<string>();
  if (before !== "") set.add(before);
  set.delete(now);
  if (set.size > 0) olds.set(id, set);
  else olds.delete(id);
  if (!offerIt || now === "" || set.size === 0 || !offer || !canWrite()) return;
  const plan = await planLinkTexts(id);
  if (plan && plan.notes.length > 0) offer(plan);
}

/**
 * Follow the open note's title. A title that keeps changing while the user types counts as one rename, offered
 * after a quiet moment or when another note is opened.
 */
export function watchRenames(quietMs = 2500): () => void {
  const check = (): void => {
    const sel = selectedId();
    if (lastSelected !== null && lastSelected !== sel) {
      clearTimeout(timer);
      void settle(lastSelected);
    }
    lastSelected = sel;
    if (sel === null) return;
    const now = titleOf(sel);
    if (now === null) return;
    const before = baseline.get(sel);
    if (before === undefined) {
      baseline.set(sel, now);
      return;
    }
    clearTimeout(timer);
    if (now !== before) timer = setTimeout(() => void settle(sel), quietMs);
  };
  const off = subscribeNotes(check);
  check();
  return () => {
    off();
    clearTimeout(timer);
  };
}

/** A note with a rename not yet offered or updated. */
export function hasRename(id: string): boolean {
  const now = titleOf(id);
  if (now === null || now === "") return false;
  const before = baseline.get(id);
  return (olds.get(id)?.size ?? 0) > 0 || (before !== undefined && before !== "" && before !== now);
}

/** Forget what is known about renames (tests). */
export function resetRenames(): void {
  baseline.clear();
  olds.clear();
  clearTimeout(timer);
  lastSelected = null;
}

/** The notes whose links to `id` would be updated, with their link counts. Nothing is written. */
export async function planLinkTexts(id: string): Promise<LinkTextPlan | null> {
  const key = id.toUpperCase();
  await settle(key, false).catch(() => undefined);
  const title = titleOf(key);
  const set = olds.get(key);
  if (!title || !set || set.size === 0) return null;
  const sources = [...new Set(backlinksOf(key).map((b) => b.source))].filter((s) => s !== key);
  const notes: LinkTextTarget[] = [];
  for (const source of sources) {
    const rec = await readNote(source);
    if (!rec || rec.trashedAt != null || rec.readOnly != null) continue;
    const { count } = rewriteLinkTexts(rec.text, key, set, title);
    if (count > 0) notes.push({ id: rec.id, title: titleOf(rec.id) || "", count });
  }
  return { id: key, title, olds: [...set], notes };
}

/** Rewrites the link texts the plan lists. Each note is read again and saved against the rev it was read at. */
export async function applyLinkTexts(
  plan: LinkTextPlan,
  now: () => Date = () => new Date(),
): Promise<LinkTextResult> {
  const result: LinkTextResult = { notes: 0, links: 0, skipped: 0 };
  const set = new Set(plan.olds);
  for (const n of plan.notes) {
    try {
      await flushPending(n.id);
      const rec = await readNote(n.id);
      if (!rec || rec.trashedAt != null || rec.readOnly != null) {
        result.skipped++;
        continue;
      }
      const r = rewriteLinkTexts(rec.text, plan.id, set, plan.title);
      if (r.count === 0) continue;
      let next = r.text;
      try {
        next = updateMetadata(next, { updated: formatDateTime(now()) });
      } catch {
        // The block cannot be rewritten (invalid frontmatter): the link text alone is saved.
      }
      await saveText(rec.id, next, rec.rev);
      result.notes++;
      result.links += r.count;
    } catch (err) {
      console.warn("link text update: a note was not written", err);
      result.skipped++;
    }
  }
  // What the links showed is now the title: nothing left to update for these.
  olds.delete(plan.id);
  return result;
}
