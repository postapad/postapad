// Running the built-in skills on the open note. Each run is the user's explicit action (menu, palette, context menu);
// it queues a job whose answer is parsed by the pure parsers in core (`skill-run.ts`) into a suggestion card or an
// inline edit. Nothing is written until the user accepts. The skill's prompt comes from the skill registry (so the
// user's edits apply); provider and model come from the per-skill setting.
import {
  bodyChars,
  bodyLabels,
  harnessAllowed,
  lineViewToStored,
  noteBody,
  parseBeamer,
  parseFindLinks,
  parseOrganize,
  parseRestyle,
  composeSkillSystem,
  parseTitles,
  type AiChatResult,
  type SkillFormatId,
  titleState,
} from "@postapad/core";
import { t, getLang } from "../../i18n";
import { getActiveEditor } from "../../editor/commands";
import { getBindingStatus } from "../../editor/binding";
import { allEntries, getEntry, readNote } from "../../notes/store";
import { definedLabelsOf } from "../../labels/defined";
import { getLabelDefs } from "../../labels/store";
import { showToast } from "../../shell/toast";
import { aiSettings } from "../gate";
import { resolveTarget, startAiJob, startSplitJobs, type SystemBuilder } from "../panel/start";
import { setAiPanelVisible } from "../panel/state";
import { getSkillRegistry } from "./store";

const LANGUAGE: Record<string, string> = { en: "English", ko: "Korean" };
const language = (): string => LANGUAGE[getLang()] ?? getLang();

interface Open {
  noteId: string;
  text: string;
}

function openNote(): Open | null {
  const ed = getActiveEditor();
  const noteId = getBindingStatus().id;
  if (!ed || !noteId || ed.isReadOnly()) {
    showToast(t("ai.skill.noNote", "Open a note you can edit first."));
    return null;
  }
  return { noteId, text: ed.getValue() };
}

/** A note by id for a rerun of an earlier job: its stored text, or the "no longer exists" toast when it is gone. */
async function storedNote(noteId: string): Promise<Open | null> {
  if (getActiveEditor() && getBindingStatus().id?.toUpperCase() === noteId.toUpperCase()) {
    return openNote();
  }
  const rec = await readNote(noteId);
  if (rec?.trashedAt === null) return { noteId, text: rec.text };
  showToast(t("window.missing", "This note no longer exists."));
  return null;
}

const skillPrompt = (id: string): { prompt: string; explore: boolean; web: boolean } | null => {
  const s = getSkillRegistry().getSkill(id)?.skill;
  return s ? { prompt: s.prompt, explore: s.explore, web: s.web === true } : null;
};

/** The system message of a built-in skill, made once the model is known (its prompt style and own instructions). */
const systemOf =
  (skill: { prompt: string }, id: SkillFormatId): SystemBuilder =>
  (h) =>
    composeSkillSystem(skill.prompt, language(), id, h);

const started = (id: string | null): void => {
  if (id) setAiPanelVisible(true);
};

const titleOf = (id: string): string => {
  const e = getEntry(id);
  return e && !e.untitled && e.title !== "" ? e.title : t("sidebar.untitled", "Untitled");
};

/** Labels, topics and a group move for the open note, as a card. */
export async function runOrganize(): Promise<void> {
  const open = openNote();
  const skill = skillPrompt("organize");
  if (!open || !skill) return;
  const body = noteBody(open.text);
  const entries = allEntries().filter((e) => e.trashedAt === null);
  const groups = [...new Set(entries.map((e) => e.group).filter((g) => g !== ""))].sort();
  const globalNames = getLabelDefs().map((d) => d.name);
  const vaultLabels = [
    // Vault labels only: a note's local labels are not vault labels.
    ...new Set(entries.flatMap((e) => definedLabelsOf(e, globalNames) ?? [])),
  ]
    .sort()
    .slice(0, 100);
  const current = getEntry(open.noteId);
  const currentLabels = bodyLabels(body);
  const context = [
    `Title: ${titleOf(open.noteId)}`,
    `Group: ${current?.group || "(none)"}`,
    `Labels on the note: ${currentLabels.join(", ") || "(none)"}`,
    `Existing labels in the vault: ${vaultLabels.join(", ") || "(none)"}`,
    `Existing groups: ${groups.join(" | ") || "(none)"}`,
    "",
    body,
  ].join("\n");
  started(
    await startAiJob({
      skillId: "organize",
      prompt: t("ai.job.organize", "Organize this note."),
      system: systemOf(skill, "organize"),
      web: skill.web,
      context: { noteId: open.noteId, text: context },
      toSuggestion: (r) =>
        parseOrganize(r, {
          noteId: open.noteId,
          currentLabels,
          groups,
          currentGroup: current?.group ?? "",
        }),
    }),
  );
}

/**
 * The selection rewritten in the user's style, as an inline edit on the selection. A selection longer than one
 * request holds is sent in parts (cut at headings or paragraphs); each part comes back as its own edit to accept or
 * reject, in order.
 */
export async function runRestyle(): Promise<void> {
  const open = openNote();
  const skill = skillPrompt("restyle");
  const ed = getActiveEditor();
  if (!open || !skill || !ed) return;
  const sel = ed.getSelection();
  const start = open.text.length - noteBody(open.text).length;
  const from = lineViewToStored(open.text, sel.from) - start;
  const to = lineViewToStored(open.text, sel.to) - start;
  if (sel.from === sel.to || from < 0) {
    showToast(t("ai.skill.selectFirst", "Select the Markdown to restyle first."));
    return;
  }
  const selected = noteBody(open.text).slice(from, to);
  const ids = await startSplitJobs(
    {
      skillId: "restyle",
      prompt: t("ai.job.restyle", "Rewrite this Markdown."),
      system: systemOf(skill, "restyle"),
      web: skill.web,
      context: { noteId: open.noteId, text: selected },
      canSplit: true,
    },
    (piece) => {
      const at = from + piece.offset;
      const range = {
        noteText: open.text,
        noteId: open.noteId,
        from: at,
        to: at + piece.text.length,
      };
      return { toSuggestion: (r) => parseRestyle(r, range) };
    },
  );
  started(ids[0] ?? null);
}

/** Link cards from the open note to other notes (explores the vault with read-only tools when that is on). */
export async function runFindLinks(
  opts: { explore?: boolean; noteId?: string } = {},
): Promise<void> {
  const open = opts.noteId ? await storedNote(opts.noteId) : openNote();
  const skill = skillPrompt("find-links");
  if (!open || !skill) return;
  const body = noteBody(open.text);
  const self = open.noteId.toUpperCase();
  const others = allEntries()
    .filter((e) => e.trashedAt === null && e.id.toUpperCase() !== self)
    .sort((a, b) => b.modified - a.modified);
  const ai = aiSettings();
  const target = resolveTarget(ai, {
    skillId: "find-links",
    prompt: "",
    context: { noteId: null, text: "" },
  });
  const provider = target ? ai.providers.find((p) => p.id === target.providerId) : undefined;
  // Exploring needs a provider that supports it; with "ask each time" the provider is only known at run time, so the
  // parser below goes by whether the run was explored (verifiedNotes is set only then).
  const explore =
    opts.explore === false
      ? false
      : provider
        ? harnessAllowed(ai, skill, { config: provider })
        : ai.explore && skill.explore;
  const offered = others.slice(0, 40);
  const idsOf = (list: readonly { id: string }[]) => new Set(list.map((e) => e.id.toUpperCase()));
  const allOthers = idsOf(others);
  const offeredIds = idsOf(offered);
  const linked = new Set(
    (body.match(/[0-7][0-9A-HJKMNP-TV-Z]{25}/gi) ?? []).map((i) => i.toUpperCase()),
  );
  const context = [
    `Current note (id ${open.noteId}):`,
    body,
    "",
    "Candidate notes (id | title):",
    ...offered.map((e) => `${e.id} | ${titleOf(e.id)}`),
  ].join("\n");
  started(
    await startAiJob({
      skillId: "find-links",
      prompt: t("ai.job.findLinks", "Suggest links from the current note."),
      system: systemOf(skill, "find-links"),
      web: skill.web,
      context: { noteId: open.noteId, text: context },
      ...(explore
        ? {
            harness: {
              question: `${t("ai.job.findLinks", "Suggest links from the current note.")}\n\n${context}`,
            },
          }
        : {}),
      toSuggestion: (r) =>
        parseFindLinks(r, {
          noteId: open.noteId,
          allowed: r.verifiedNotes ? allOthers : offeredIds, // not explored: only the notes that were offered
          linked,
          body,
        }),
    }),
  );
}

/** The note reshaped for Beamer slides, as a new-note card that previews the result before anything is exported. */
export async function runBeamer(): Promise<void> {
  const open = openNote();
  const skill = skillPrompt("beamer-assist");
  if (!open || !skill) return;
  const title = `${titleOf(open.noteId)} (Beamer)`;
  started(
    await startAiJob({
      skillId: "beamer-assist",
      prompt: t("ai.job.beamer", "Reshape this note for Beamer slides."),
      system: systemOf(skill, "beamer-assist"),
      web: skill.web,
      context: { noteId: open.noteId, text: noteBody(open.text) },
      toSuggestion: (r) => parseBeamer(r, title),
    }),
  );
}

/** How much of a note the Title skill reads: the start says what a note is about. */
const TITLE_INPUT_CHARS = 12_000;

/**
 * Titles for a note, as a suggestion that gives the note a heading (or sets its title property) only on accept.
 * `auto` is the background run of the automatic mode: it never asks which provider to use, never opens the AI panel and
 * says nothing when it cannot run; the caller (the automatic mode) has checked that the user switched it on. Returns the
 * job id, or null when nothing was started.
 */
export async function runTitle(
  opts: { noteId?: string; auto?: boolean } = {},
): Promise<string | null> {
  const skill = skillPrompt("title");
  if (!skill) return null;
  let open: Open | null;
  if (opts.auto && opts.noteId) {
    const rec = await readNote(opts.noteId);
    open = rec?.trashedAt === null ? { noteId: opts.noteId, text: rec.text } : null;
  } else open = opts.noteId ? await storedNote(opts.noteId) : openNote();
  if (!open) return null;
  if (titleState(open.text).state === "code") {
    if (!opts.auto) showToast(t("ai.title.code", "A code note has no title to suggest."));
    return null;
  }
  if (bodyChars(open.text) === 0) {
    if (!opts.auto) showToast(t("ai.title.empty.note", "Write something in the note first."));
    return null;
  }
  const request = {
    skillId: "title",
    prompt: t("ai.job.title", "Suggest a title for this note."),
    system: systemOf(skill, "title"),
    web: skill.web && opts.auto !== true, // the automatic background run never searches the web
    context: { noteId: open.noteId, text: noteBody(open.text).slice(0, TITLE_INPUT_CHARS) },
    toSuggestion: (r: AiChatResult) => parseTitles(r, { noteId: open.noteId, noteText: open.text }),
  };
  if (opts.auto) return resolveTarget(aiSettings(), request) ? startAiJob(request) : null;
  const id = await startAiJob(request);
  started(id);
  return id;
}
