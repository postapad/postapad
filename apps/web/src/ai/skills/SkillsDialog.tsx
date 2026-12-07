// Skill editor: lists built-in and user skills, edits title / description / instructions with a
// per-field reset to the built-in text, resets a whole override (moved to the trash) and creates user skills.
// No AI call happens here.
import { useEffect, useRef, useState } from "preact/hooks";
import {
  AI_SKILL_INPUTS,
  AI_SKILL_OUTPUTS,
  SKILL_LIMITS,
  isAiId,
  newSkillId,
  sameSkill,
  type AiSkillDef,
  type AiSkillInput,
  type AiSkillOutput,
  type SkillEntry,
  type SkillField,
} from "@postapad/core";
import { t, useLang } from "../../i18n";
import { useAiAvailable } from "../gate";
import { getSkillRegistry } from "./store";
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
  prompt: "",
});

import { skillLabel } from "./display";

const sourceText = (e: SkillEntry): string =>
  e.source === "builtin"
    ? t("ai.skills.builtin", "Built-in")
    : e.source === "override"
      ? t("ai.skills.edited", "Edited")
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

  function select(e: SkillEntry): void {
    setSelected(e.skill.id);
    setDraft(e.skill);
    setError("");
  }

  const builtin = current?.builtin ?? null;
  const dirty = isNew ? draft.name.trim() !== "" : !!current && !sameSkill(current.skill, draft);
  const editableKinds = isNew || current?.source === "user";

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setError("");
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      class="dialog"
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
            <button type="button" data-testid="skill-new" onClick={startNew}>
              {t("ai.skills.new", "New skill...")}
            </button>
          </div>
          <div class="skills-edit">
            {(current ?? isNew) && (
              <>
                {field("name", t("ai.skills.fieldTitle", "Title"), (v, set) => (
                  <input
                    type="text"
                    data-testid="skill-name"
                    value={v}
                    maxLength={SKILL_LIMITS.name}
                    onInput={(ev) => set((ev.target as HTMLInputElement).value)}
                  />
                ))}
                {field("description", t("ai.skills.fieldDescription", "Description"), (v, set) => (
                  <input
                    type="text"
                    data-testid="skill-description"
                    value={v}
                    maxLength={SKILL_LIMITS.description}
                    onInput={(ev) => set((ev.target as HTMLInputElement).value)}
                  />
                ))}
                {field("prompt", t("ai.skills.fieldPrompt", "Instructions"), (v, set) => (
                  <textarea
                    data-testid="skill-prompt"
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
            {current && current.source !== "builtin" && (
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
              disabled={!dirty}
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
