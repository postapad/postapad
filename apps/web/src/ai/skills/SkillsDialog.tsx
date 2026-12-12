// Skill editor: lists built-in and user skills, edits title / description / instructions with a
// per-field reset to the built-in text, resets a whole override (moved to the trash) and creates user skills.
// No AI call happens here.
import { useEffect, useRef, useState } from "preact/hooks";
import {
  AI_SKILL_INPUTS,
  AI_SKILL_OUTPUTS,
  MAX_CHAIN_STAGES,
  SKILL_LIMITS,
  chainProblem,
  isAiId,
  newSkillId,
  sameSkill,
  type AiSkillDef,
  type AiSkillInput,
  type AiSkillOutput,
  type AiSkillRole,
  type SkillEntry,
  type SkillField,
} from "@postapad/core";
import { t, useLang } from "../../i18n";
import { aiSettings, useAiAvailable } from "../gate";
import { resolveTarget } from "../panel/start";
import { chainProblemText, runChainSkill } from "./chain";
import {
  getSkillRegistry,
  listRemovedSkills,
  restoreRemovedSkill,
  type RemovedSkill,
} from "./store";
import { setSkillsDialogOpen, useSkillsDialogOpen } from "./ui";
import "./skills.css";

const NEW = "";

const blank = (): AiSkillDef => ({
  id: NEW,
  name: "",
  description: "",
  input: "note",
  output: "text",
  explore: false,
  then: [],
  role: "transform",
  retry: 0,
  prompt: "",
});

import { skillLabel } from "./display";

const sourceText = (e: SkillEntry): string =>
  e.source === "builtin"
    ? t("ai.skills.builtin", "Built-in")
    : e.source === "override"
      ? t("ai.skills.edited", "Edited")
      : e.source === "plugin"
        ? t("ai.skills.fromPlugin", "Plugin: {name}", { name: e.plugin?.name ?? "" })
        : t("ai.skills.yours", "Yours");

/** Mounted (and loading skills) only while AI is available. */
export function SkillsDialog() {
  return useAiAvailable() ? <SkillsDialogBody /> : null;
}

function SkillsDialogBody() {
  useLang();
  const open = useSkillsDialogOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const reg = getSkillRegistry();
  const [entries, setEntries] = useState<readonly SkillEntry[]>(reg.listSkills());
  const [selected, setSelected] = useState<string>("");
  const [draft, setDraft] = useState<AiSkillDef>(blank());
  const [error, setError] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const [removed, setRemoved] = useState<readonly RemovedSkill[]>([]);

  useEffect(() => {
    const sync = () => setEntries(reg.listSkills());
    const off = reg.onChange(sync);
    void reg.load();
    return off;
  }, [reg]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setError("");
      setShowRemoved(false);
      el.showModal();
      void reg.load();
    }
    if (!open && el.open) el.close();
  }, [open, reg]);

  const current = entries.find((e) => e.skill.id === selected);
  const isNew = selected === NEW;
  // Pick the first skill once the list is there.
  useEffect(() => {
    if (open && !isNew && !current && entries[0]) select(entries[0]);
  }, [open, entries, current, isNew]);

  const loadRemoved = async (): Promise<void> => {
    try {
      setRemoved(await listRemovedSkills());
    } catch {
      setRemoved([]);
    }
  };

  const openRemoved = (): void => {
    setShowRemoved(true);
    setError("");
    void loadRemoved();
  };

  const restore = (r: RemovedSkill): Promise<void> =>
    run(async () => {
      const id = await restoreRemovedSkill(r);
      await reg.load();
      await loadRemoved();
      const back = reg.getSkill(id);
      if (back) select(back);
      setShowRemoved(false);
    });

  function select(e: SkillEntry): void {
    setShowRemoved(false);
    setSelected(e.skill.id);
    setDraft(e.skill);
    setError("");
  }

  const builtin = current?.builtin ?? null;
  const dirty = isNew ? draft.name.trim() !== "" : !!current && !sameSkill(current.skill, draft);
  const fromPlugin = current?.source === "plugin";
  const editableKinds = isNew || current?.source === "user";

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setError("");
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      void reg.load(); // a conflict means the stored files changed: show what is there now
    }
  };

  const save = (): Promise<void> =>
    run(async () => {
      if (draft.name.trim() === "") {
        throw new Error(t("ai.skills.needName", "Give the skill a title."));
      }
      if (draft.prompt.trim() === "") {
        throw new Error(t("ai.skills.needPrompt", "The instructions cannot be empty."));
      }
      let def = draft;
      if (isNew) {
        def = { ...draft, id: newSkillId(draft.name, new Set(entries.map((e) => e.skill.id))) };
      }
      if (!isAiId(def.id)) throw new Error(t("ai.skills.badId", "That skill id is not valid."));
      await reg.saveOverride(def);
      const saved = reg.getSkill(def.id);
      if (saved) select(saved);
    });

  const resetField = (field: SkillField): void => {
    if (builtin) setDraft({ ...draft, [field]: builtin[field] });
  };

  const copyToMine = (): Promise<void> =>
    run(async () => {
      const id = await reg.copyPluginSkill(selected);
      const copy = reg.getSkill(id);
      if (copy) select(copy);
    });

  const resetSkill = (): Promise<void> =>
    run(async () => {
      await reg.resetOverride(selected);
      const after = reg.getSkill(selected);
      if (after) select(after);
      else {
        const first = reg.listSkills()[0];
        if (first) select(first);
      }
    });

  const startNew = (): void => {
    setSelected(NEW);
    setDraft(blank());
    setError("");
  };

  const field = (
    key: SkillField,
    label: string,
    control: (value: string, set: (v: string) => void) => preact.JSX.Element,
  ) => {
    const differs = !!builtin && draft[key] !== builtin[key];
    return (
      <div class="skills-field">
        <div class="skills-field-head">
          <label>{label}</label>
          {differs && (
            <button
              type="button"
              data-testid={`skill-reset-${key}`}
              onClick={() => resetField(key)}
            >
              {t("ai.skills.resetField", "Reset to built-in")}
            </button>
          )}
        </div>
        {control(draft[key], (v) => setDraft({ ...draft, [key]: v }))}
      </div>
    );
  };

  return (
    <dialog
      ref={ref}
      class="dialog skills-window"
      data-testid="skills-dialog"
      data-backdrop="guard"
      aria-labelledby="skills-title"
      onClose={() => setSkillsDialogOpen(false)}
    >
      {open && (
        <div class="dialog-body skills-dialog">
          <h2 id="skills-title">{t("ai.skills.title", "AI skills")}</h2>
          <p class="dialog-note">
            {t(
              "ai.skills.note",
              "A skill is the set of instructions the AI follows for one kind of task. Your edits replace the built-in text on this device; reset brings it back, and the edited copy goes to the trash.",
            )}
          </p>
          <div class="skills-list" role="list" data-testid="skills-list">
            {entries.map((e) => (
              <button
                type="button"
                role="listitem"
                key={e.skill.id}
                data-testid={`skill-item-${e.skill.id}`}
                aria-current={e.skill.id === selected ? "true" : undefined}
                onClick={() => select(e)}
              >
                {skillLabel(e)} <span class="skills-tag">{sourceText(e)}</span>
              </button>
            ))}
          </div>
          <div class="skills-bottom">
            <button type="button" data-testid="skill-new" onClick={startNew}>
              {t("ai.skills.new", "New skill")}
            </button>
            <button type="button" data-testid="skills-removed-open" onClick={openRemoved}>
              {t("ai.skills.removed", "Deleted skills")}
            </button>
          </div>
          <div class="skills-edit">
            {showRemoved && (
              <div data-testid="skills-removed">
                <p class="dialog-note">
                  {t(
                    "ai.skills.removedNote",
                    "Skills that were moved to the trash, here or by a sync from another device. Restoring brings the file back; a skill that is in use is kept and the restored one gets a new id.",
                  )}
                </p>
                {removed.length === 0 && (
                  <p class="dialog-note" data-testid="skills-removed-empty">
                    {t("ai.skills.removedNone", "No removed skills.")}
                  </p>
                )}
                {removed.map((r) => (
                  <div
                    class="skills-field"
                    key={`${r.id}-${r.at}`}
                    data-testid="skills-removed-item"
                  >
                    <div class="skills-field-head">
                      <span>
                        {r.title} <span class="skills-tag">{new Date(r.at).toLocaleString()}</span>
                      </span>
                      <button
                        type="button"
                        data-testid={`skill-restore-${r.id}`}
                        onClick={() => void restore(r)}
                      >
                        {t("ai.skills.restore", "Restore")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {!showRemoved && (current ?? isNew) && (
              <>
                {field("name", t("ai.skills.fieldTitle", "Title"), (v, set) => (
                  <input
                    type="text"
                    data-testid="skill-name"
                    readOnly={fromPlugin}
                    value={v}
                    maxLength={SKILL_LIMITS.name}
                    onInput={(ev) => set((ev.target as HTMLInputElement).value)}
                  />
                ))}
                {field("description", t("ai.skills.fieldDescription", "Description"), (v, set) => (
                  <input
                    type="text"
                    data-testid="skill-description"
                    readOnly={fromPlugin}
                    value={v}
                    maxLength={SKILL_LIMITS.description}
                    onInput={(ev) => set((ev.target as HTMLInputElement).value)}
                  />
                ))}
                {field("prompt", t("ai.skills.fieldPrompt", "Instructions"), (v, set) => (
                  <textarea
                    data-testid="skill-prompt"
                    readOnly={fromPlugin}
                    value={v}
                    onInput={(ev) => set((ev.target as HTMLTextAreaElement).value)}
                  />
                ))}
                <div class="skills-field">
                  <label>{t("ai.skills.reads", "Reads")}</label>
                  <select
                    data-testid="skill-input"
                    disabled={!editableKinds}
                    value={draft.input}
                    onChange={(ev) =>
                      setDraft({
                        ...draft,
                        input: (ev.target as HTMLSelectElement).value as AiSkillInput,
                      })
                    }
                  >
                    {AI_SKILL_INPUTS.map((k) => (
                      <option key={k} value={k}>
                        {inputName(k)}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="skills-field">
                  <label>{t("ai.skills.produces", "Produces")}</label>
                  <select
                    data-testid="skill-output"
                    disabled={!editableKinds}
                    value={draft.output}
                    onChange={(ev) =>
                      setDraft({
                        ...draft,
                        output: (ev.target as HTMLSelectElement).value as AiSkillOutput,
                      })
                    }
                  >
                    {AI_SKILL_OUTPUTS.map((k) => (
                      <option key={k} value={k}>
                        {outputName(k)}
                      </option>
                    ))}
                  </select>
                </div>
                {!fromPlugin && aiSettings().web.enabled && (
                  <label class="skills-field skills-web">
                    <input
                      type="checkbox"
                      data-testid="skill-web"
                      checked={draft.web === true}
                      onChange={(ev) => {
                        const next = { ...draft };
                        if (ev.currentTarget.checked) next.web = true;
                        else delete next.web;
                        setDraft(next);
                      }}
                    />{" "}
                    {t("ai.skills.web", "May search the web when it runs")}
                  </label>
                )}
                {fromPlugin && (
                  <p class="dialog-note" data-testid="skill-plugin-note">
                    {t(
                      "ai.skills.pluginNote",
                      "This skill comes from the plugin {name} and cannot be edited here. Copy it to your skills to change it. It only supplies instructions; it never runs code.",
                      { name: current.plugin?.name ?? "" },
                    )}
                  </p>
                )}
                {!fromPlugin && (
                  <ChainEditor
                    draft={draft}
                    entries={entries}
                    setDraft={setDraft}
                    dirty={dirty}
                    onRun={() => {
                      setSkillsDialogOpen(false);
                      void runChainSkill(draft.id);
                    }}
                  />
                )}
              </>
            )}
            {reg.invalidFiles().length > 0 && (
              <p class="dialog-note" data-testid="skills-invalid">
                {t(
                  "ai.skills.invalid",
                  "Some saved skill files could not be read and were left as they are: {ids}",
                  {
                    ids: reg.invalidFiles().join(", "),
                  },
                )}
              </p>
            )}
            <p class="label-error" role="alert" data-testid="skills-error">
              {error}
            </p>
          </div>
          <div class="dialog-actions">
            {fromPlugin && (
              <>
                <button
                  type="button"
                  data-testid="skill-run"
                  onClick={() => {
                    setSkillsDialogOpen(false);
                    void runChainSkill(selected);
                  }}
                >
                  {t("ai.skills.run", "Run on the selection or note")}
                </button>
                <button
                  type="button"
                  class="primary"
                  data-testid="skill-copy"
                  onClick={() => void copyToMine()}
                >
                  {t("ai.skills.copy", "Copy to my skills")}
                </button>
              </>
            )}
            {current && current.source !== "builtin" && !fromPlugin && (
              <button type="button" data-testid="skill-reset" onClick={() => void resetSkill()}>
                {current.source === "override"
                  ? t("ai.skills.reset", "Reset to built-in")
                  : t("ai.skills.trash", "Move to trash")}
              </button>
            )}
            <button
              type="button"
              class="primary"
              data-testid="skill-save"
              disabled={!dirty || fromPlugin}
              hidden={fromPlugin}
              onClick={() => void save()}
            >
              {t("ai.skills.save", "Save")}
            </button>
            <button type="button" autofocus onClick={() => setSkillsDialogOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

const inputName = (k: AiSkillInput): string =>
  k === "selection"
    ? t("ai.skills.in.selection", "The selected text")
    : k === "note"
      ? t("ai.skills.in.note", "The open note")
      : k === "notes"
        ? t("ai.skills.in.notes", "Several notes")
        : k === "previous"
          ? t("ai.skills.in.previous", "The answer of the stage before")
          : t("ai.skills.in.vault", "The whole vault");

const outputName = (k: AiSkillOutput): string =>
  k === "edit"
    ? t("ai.skills.out.edit", "A text change")
    : k === "text"
      ? t("ai.skills.out.text", "A text answer")
      : k === "labels"
        ? t("ai.skills.out.labels", "Label suggestions")
        : k === "links"
          ? t("ai.skills.out.links", "Link suggestions")
          : t("ai.skills.out.note", "A new note");

/** The provider and model a skill runs with as its task setting says, as one line. */
function modelLine(skillId: string): string {
  const ai = aiSettings();
  const target = resolveTarget(ai, { skillId, prompt: "", context: { noteId: null, text: "" } });
  if (!target) return t("ai.chain.modelNone", "no model chosen (Ask each time)");
  const provider = ai.providers.find((p) => p.id === target.providerId);
  return `${provider?.name ?? target.providerId} / ${target.model}`;
}

/** Role, retry and the ordered `then` stages of a skill, each with the model it will use. */
function ChainEditor(props: {
  draft: AiSkillDef;
  entries: readonly SkillEntry[];
  setDraft: (d: AiSkillDef) => void;
  dirty: boolean;
  onRun: () => void;
}) {
  const { draft, entries, setDraft } = props;
  const byId = new Map(entries.map((e) => [e.skill.id, e.skill]));
  byId.set(draft.id, draft);
  const stageIds = [draft.id, ...draft.then];
  const candidates = entries.filter(
    (e) =>
      e.skill.id !== draft.id &&
      !draft.then.includes(e.skill.id) &&
      e.skill.input === "previous" &&
      e.skill.then.length === 0,
  );
  const problem = draft.then.length > 0 ? chainProblem((id) => byId.get(id), draft) : null;
  const move = (i: number, d: number): void => {
    const next = [...draft.then];
    const [x] = next.splice(i, 1);
    next.splice(i + d, 0, x!);
    setDraft({ ...draft, then: next });
  };
  return (
    <div class="skills-field skills-chain" data-testid="skill-chain">
      <label>{t("ai.chain.title", "Then run (a chain)")}</label>
      <p class="dialog-note">
        {t(
          "ai.chain.note",
          "After this skill, the skills below run in order, each on the answer before. Each stage uses the model set for its own skill. Up to {max} stages in all; only the last answer becomes a suggestion.",
          { max: String(MAX_CHAIN_STAGES) },
        )}
      </p>
      <ol class="skills-stages" data-testid="skill-stages">
        {stageIds.map((id, i) => (
          <li key={id} data-testid={`skill-stage-${String(i)}`}>
            <span class="skills-stage-n">{i + 1}.</span>
            <span class="skills-stage-name">
              {byId.get(id)?.name ?? id}
              {byId.get(id)?.role === "check" ? ` (${t("ai.chain.role.check", "check")})` : ""}
            </span>
            <span class="skills-stage-model" data-testid={`skill-stage-model-${String(i)}`}>
              {modelLine(id)}
            </span>
            {i > 0 && (
              <>
                <button
                  type="button"
                  aria-label={t("ai.chain.up", "Move up")}
                  disabled={i < 2}
                  onClick={() => move(i - 1, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={t("ai.chain.down", "Move down")}
                  disabled={i >= stageIds.length - 1}
                  onClick={() => move(i - 1, 1)}
                >
                  ↓
                </button>
                <button
                  type="button"
                  aria-label={t("ai.chain.remove", "Remove this stage")}
                  onClick={() => setDraft({ ...draft, then: draft.then.filter((x) => x !== id) })}
                >
                  ×
                </button>
              </>
            )}
          </li>
        ))}
      </ol>
      <select
        data-testid="skill-then-add"
        disabled={candidates.length === 0 || stageIds.length >= MAX_CHAIN_STAGES}
        value=""
        onChange={(ev) => {
          const id = (ev.target as HTMLSelectElement).value;
          if (id) setDraft({ ...draft, then: [...draft.then, id] });
        }}
      >
        <option value="">{t("ai.chain.add", "Add a stage...")}</option>
        {candidates.map((e) => (
          <option key={e.skill.id} value={e.skill.id}>
            {e.skill.name}
          </option>
        ))}
      </select>
      <label class="skills-inline">
        {t("ai.chain.role", "This skill is a")}{" "}
        <select
          data-testid="skill-role"
          value={draft.role}
          onChange={(ev) =>
            setDraft({ ...draft, role: (ev.target as HTMLSelectElement).value as AiSkillRole })
          }
        >
          <option value="transform">{t("ai.chain.role.transform", "step that rewrites")}</option>
          <option value="check">
            {t("ai.chain.role.checkLong", "check that can stop the chain")}
          </option>
        </select>
      </label>
      {draft.role === "check" && (
        <label class="skills-inline">
          <input
            type="checkbox"
            data-testid="skill-retry"
            checked={draft.retry > 0}
            onChange={(ev) =>
              setDraft({ ...draft, retry: (ev.target as HTMLInputElement).checked ? 1 : 0 })
            }
          />{" "}
          {t("ai.chain.retry", "When it finds problems, send the stage before it back once")}
        </label>
      )}
      {problem && (
        <p class="label-error" data-testid="skill-chain-problem">
          {chainProblemText(problem)}
        </p>
      )}
      {draft.then.length > 0 && !problem && !props.dirty && (
        <button type="button" data-testid="skill-chain-run" onClick={props.onRun}>
          {t("ai.chain.run", "Run this chain on the selection or note")}
        </button>
      )}
    </div>
  );
}
