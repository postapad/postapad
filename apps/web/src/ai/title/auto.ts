// The automatic title mode (Settings > AI, off by default). When the user leaves a note they edited, and the note has
// no proper title but some content, one request for a title is queued in the background; the answer shows as a quiet
// bar on that note and is applied only when the user accepts it. Nothing happens while typing (no timer), never during
// an IME composition, and a note already asked about is not asked again unless its content changed a lot.
import { bodyChars, changedALot, isAutoTitleCandidate } from "@postapad/core";
import {
  clearUserEdited,
  getBindingStatus,
  hasUserEdited,
  subscribeBinding,
} from "../../editor/binding";
import { getActiveEditor } from "../../editor/commands";
import { flushPending, getEntry, readNote } from "../../notes/store";
import { aiSettings, whenAiAvailable, type GateSource } from "../gate";
import { getAiJobs } from "../panel/host";
import { runTitle } from "../skills/run";
import { resolveTarget } from "../panel/start";
import { deviceAsked, type AskedMemory } from "./asked";

/** What the automatic mode reads and does; the app's own values by default, fakes in tests. */
export interface AutoTitleDeps {
  enabled(): boolean;
  /** The id of the note open in the main editor, or null. */
  openId(): string | null;
  subscribe(fn: () => void): () => void;
  /** The stored revision of a note, or null when it is gone, trashed or read-only (nothing to ask about). */
  rev(id: string): string | null;
  /** The user typed into the note in this window since it was opened (not a pull or another window's save). */
  edited(id: string): boolean;
  /** Starts counting edits afresh (the note was just opened). */
  clearEdited(id: string): void;
  /** Writes what the editor still holds for the note. */
  flush(id: string): Promise<void>;
  composing(): boolean;
  text(id: string): Promise<string | null>;
  /** A provider and model are chosen for the Title skill (the mode never asks which one to use). */
  hasTarget(): boolean;
  /** A title job for the note is waiting or running already. */
  busy(id: string): boolean;
  request(id: string): Promise<unknown>;
  asked: AskedMemory;
}

/** Returns the stop function. */
export function createAutoTitles(deps: AutoTitleDeps): () => void {
  let cur: { id: string; rev: string } | null = null;
  const consider = async (left: { id: string; rev: string }): Promise<void> => {
    if (!deps.enabled() || !deps.hasTarget()) return;
    await deps.flush(left.id);
    if (deps.composing()) return; // an IME composition is never interrupted or acted on
    if (deps.rev(left.id) === null) return; // gone, trashed or read-only
    if (!deps.edited(left.id)) return; // only looked at here, not edited by the user in this window
    const text = await deps.text(left.id);
    if (text === null || !isAutoTitleCandidate(text)) return;
    const chars = bodyChars(text);
    const before = deps.asked.get(left.id);
    if (before !== undefined && !changedALot(before, chars)) return;
    if (deps.busy(left.id)) return;
    deps.asked.set(left.id, chars);
    await deps.request(left.id);
  };
  const onChange = (): void => {
    const id = deps.openId()?.toUpperCase() ?? null;
    if (id === (cur?.id ?? null)) return;
    const left = cur;
    cur = id === null ? null : { id, rev: deps.rev(id) ?? "" };
    if (id !== null) deps.clearEdited(id);
    if (left) void consider(left).catch(() => undefined);
  };
  onChange();
  return deps.subscribe(onChange);
}

const appDeps: AutoTitleDeps = {
  enabled: () => aiSettings().autoTitle,
  openId: () => getBindingStatus().id,
  subscribe: subscribeBinding,
  rev: (id) => {
    const e = getEntry(id);
    return e?.trashedAt === null && !e.readOnly ? e.rev : null;
  },
  edited: hasUserEdited,
  clearEdited: clearUserEdited,
  flush: (id) => flushPending(id.toUpperCase()),
  composing: () => getActiveEditor()?.isComposing() ?? false,
  text: async (id) => (await readNote(id))?.text ?? null,
  hasTarget: () =>
    resolveTarget(aiSettings(), {
      skillId: "title",
      prompt: "",
      context: { noteId: null, text: "" },
    }) !== null,
  busy: (id) =>
    getAiJobs().some(
      (j) =>
        j.skillId === "title" &&
        j.noteId?.toUpperCase() === id.toUpperCase() &&
        (j.state === "queued" ||
          j.state === "running" ||
          (j.state === "done" && j.decision === null)),
    ),
  request: (id) => runTitle({ noteId: id, auto: true }),
  asked: deviceAsked,
};

/** Starts the automatic mode while AI is available; the setting is read each time a note is left. */
export function startAutoTitles(source?: GateSource): () => void {
  return whenAiAvailable(() => createAutoTitles(appDeps), source);
}
