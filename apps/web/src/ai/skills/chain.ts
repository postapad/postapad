// Running a skill chain on the open note (`then:` in the skill file). The user starts it explicitly; each stage is a
// normal queued job with its own provider and model (the stage skill's task setting), started only after the stage
// before it finished. Only the final text becomes the one suggestion, applied on accept; nothing runs but the
// fixed procedure in core `skill-chain.ts` (no code from a skill file is ever executed).
import {
  bodyChars,
  composeStageSystem,
  issuesNote,
  lineViewToStored,
  noteBody,
  parseBeamer,
  parseRestyle,
  resolveChain,
  runChain,
  type AiChainStageInfo,
  type AiJob,
  type AiSkillDef,
  type AiSuggestionDraft,
  type ChainProblem,
  type StageOutcome,
} from "@postapad/core";
import { t, getLang } from "../../i18n";
import { getActiveEditor } from "../../editor/commands";
import { getBindingStatus } from "../../editor/binding";
import { getEntry } from "../../notes/store";
import { showToast } from "../../shell/toast";
import { aiSettings } from "../gate";
import { getAiRuntime } from "../panel/host";
import { prepareJob, resolveTarget, type Target } from "../panel/start";
import { setAiPanelVisible } from "../panel/state";
import { getSkillRegistry } from "./store";

const LANGUAGE: Record<string, string> = { en: "English", ko: "Korean" };
const language = (): string => LANGUAGE[getLang()] ?? getLang();

/** The message for a chain that cannot run (shown as a toast and next to the skill in the editor). */
export function chainProblemText(p: ChainProblem): string {
  switch (p.kind) {
    case "unknown":
      return t("ai.chain.problem.unknown", "This chain names a skill that does not exist: {id}.", {
        id: p.id,
      });
    case "cycle":
      return t(
        "ai.chain.problem.cycle",
        "This chain leads back to a skill that already ran: {id}.",
        {
          id: p.id,
        },
      );
    case "too-many":
      return t("ai.chain.problem.tooMany", "A chain has at most 3 stages; this one has {count}.", {
        count: String(p.count),
      });
    case "input":
      return t(
        "ai.chain.problem.input",
        "Only the skills after the first read the previous answer, and {id} does not fit that.",
        { id: p.id },
      );
    case "nested":
      return t("ai.chain.problem.nested", "{id} has its own list of next skills; a stage cannot.", {
        id: p.id,
      });
    case "head-check":
      return t("ai.chain.problem.headCheck", "A check judges a draft; it cannot start a chain.");
    case "output":
      return t("ai.chain.problem.output", "A chain can end in an edit or a new note only.");
  }
}

/** The failure of a finished stage job as a stage outcome. */
function outcomeOf(job: AiJob, stage: number): StageOutcome {
  if (job.state === "cancelled") return { ok: false, reason: "cancelled" };
  if (job.state === "done") {
    // A cut-off answer would be passed on as if it were complete.
    if (job.notices?.some((n) => n.kind === "length-cut"))
      return {
        ok: false,
        reason: "error",
        message: t("ai.chain.cut", "The answer of stage {n} was cut off at the length limit.", {
          n: String(stage + 1),
        }),
      };
    if (job.text.trim() === "")
      return {
        ok: false,
        reason: "error",
        message: t("ai.chain.empty", "Stage {n} gave an empty answer.", { n: String(stage + 1) }),
      };
    return { ok: true, text: job.text };
  }
  return {
    ok: false,
    reason: "error",
    message:
      job.error?.message ?? t("ai.chain.failed", "Stage {n} failed.", { n: String(stage + 1) }),
  };
}

const titleOf = (id: string): string => {
  const e = getEntry(id);
  return e && !e.untitled && e.title !== "" ? e.title : t("sidebar.untitled", "Untitled");
};

/** Runs the chain that starts with skill `id` on the selection or the note, whatever the skill reads. */
export function runChainSkill(id: string): boolean {
  const reg = getSkillRegistry();
  const head: AiSkillDef | undefined = reg.getSkill(id)?.skill;
  const runtime = getAiRuntime();
  if (!head || !runtime) return false;
  const resolved = resolveChain((sid) => reg.getSkill(sid)?.skill, head);
  if (!resolved.ok) {
    showToast(chainProblemText(resolved.problem));
    return false;
  }
  const stages = resolved.stages;
  const ed = getActiveEditor();
  const noteId = getBindingStatus().id;
  if (!ed || !noteId || ed.isReadOnly()) {
    showToast(t("ai.skill.noNote", "Open a note you can edit first."));
    return false;
  }
  const text = ed.getValue();
  const body = noteBody(text);
  let from = 0;
  let to = body.length;
  if (head.input === "selection") {
    const sel = ed.getSelection();
    const start = text.length - body.length;
    from = lineViewToStored(text, sel.from) - start;
    to = lineViewToStored(text, sel.to) - start;
    if (sel.from === sel.to || from < 0) {
      showToast(t("ai.chain.selectFirst", "Select the text for this chain first."));
      return false;
    }
  } else if (head.input !== "note") {
    showToast(t("ai.chain.input", "A chain can start from the selection or the note only."));
    return false;
  } else if (bodyChars(text) === 0) {
    showToast(t("ai.title.empty.note", "Write something in the note first."));
    return false;
  }
  const original = body.slice(from, to);
  // Every stage needs its own model before anything starts (a picker in the middle of a chain would be a surprise).
  const ai = aiSettings();
  const targets: Target[] = [];
  for (const s of stages) {
    const target = resolveTarget(ai, {
      skillId: s.id,
      prompt: "",
      context: { noteId: null, text: "" },
    });
    if (!target) {
      showToast(
        t(
          "ai.chain.needModel",
          'Choose a provider and model for "{name}" in the AI settings (not "Ask each time") before running this chain.',
          { name: s.name },
        ),
      );
      return false;
    }
    targets.push(target);
  }
  const info: AiChainStageInfo[] = stages.map((s, i) => ({
    skillId: s.id,
    role: s.role,
    providerId: targets[i]!.providerId,
    model: targets[i]!.model,
  }));
  const title = `${titleOf(noteId)} (${head.name})`;
  const toSuggestion = (final: string): AiSuggestionDraft | null => {
    const result = { model: "", text: final, thinking: "", stop: "end" as const, usage: null };
    return head.output === "edit"
      ? parseRestyle(result, { noteText: text, noteId, from, to })
      : parseBeamer(result, title);
  };
  const job = runtime.jobs.startChain({
    skillId: head.id,
    noteId,
    stages: info,
    toSuggestion,
    run: (ctl) =>
      runChain(stages, original, async (r): Promise<StageOutcome> => {
        if (ctl.signal.aborted) return { ok: false, reason: "cancelled" };
        const target = targets[r.stage]!;
        const prompt = r.issues
          ? `${issuesNote(r.issues)}\n\n${t("ai.chain.yourAnswer", "Your previous answer:")}\n${r.draft ?? ""}\n\n${t("ai.chain.original", "The text to work on:")}`
          : r.skill.role === "check"
            ? t("ai.chain.promptCheck", "Check the text below.")
            : t("ai.chain.promptStage", "Work on the text below.");
        const prepared = await prepareJob(
          {
            skillId: r.skill.id,
            prompt,
            system: (h) => composeStageSystem(r.skill, language(), original, h),
            web: r.skill.web === true,
            context: { noteId, text: r.previous },
          },
          target,
        );
        if (!prepared) return { ok: false, reason: "cancelled" };
        const done = await ctl.stage(prepared, { stage: r.stage, attempt: r.attempt });
        return outcomeOf(done, r.stage);
      }),
  });
  setAiPanelVisible(true);
  return job.id !== "";
}
