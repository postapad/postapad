// Small modal forms for the group tree: a name field (new subgroup, rename) and a "where to" list (move a group
// or a note). Both are native <dialog>s, so focus stays inside and Escape cancels.
import { isImeProcessKey } from "../ime-key";
import type { GroupPath } from "@postapad/core";
import { StorageError } from "@postapad/core";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { t } from "../i18n";
import type { GroupChoice } from "./groups";

/** A message for a failed group change; nothing is lost in any case. */
export function groupErrorText(err: unknown): string {
  if (err instanceof StorageError) {
    if (err.code === "already-exists")
      return t("group.error.exists", "A group with that name already exists there.");
    if (err.code === "invalid-input")
      return t(
        "group.error.invalid",
        'That name cannot be used. Avoid / \\ : * ? " < > | and a leading dot.',
      );
    if (err.code === "not-found") return t("group.error.missing", "That group no longer exists.");
  }
  return t("group.error", "The group could not be changed. Nothing was lost.");
}

export function FormDialog({
  open,
  testid,
  title,
  confirm,
  confirmDisabled = false,
  cancelLabel,
  error,
  onCancel,
  onSubmit,
  children,
}: {
  open: boolean;
  testid: string;
  title: string;
  confirm: string;
  /** The confirm button is shown but does nothing (the form is not complete yet). */
  confirmDisabled?: boolean;
  /** Text of the cancel button (default "Cancel"). */
  cancelLabel?: string;
  error: string | null;
  onCancel: () => void;
  onSubmit: () => void;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid={testid}
      data-backdrop="guard"
      aria-labelledby={`${testid}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      {open && (
        <form
          class="dialog-body group-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
          onKeyDown={(e) => {
            // Enter that ends an IME composition must not submit the form.
            if (e.key !== "Enter") return;
            if (e.isComposing || isImeProcessKey(e)) e.preventDefault();
            else if ((e.target as HTMLElement).tagName === "SELECT") {
              // A list does not submit a form by itself.
              e.preventDefault();
              onSubmit();
            }
          }}
        >
          <h2 id={`${testid}-title`}>{title}</h2>
          {children}
          {error && (
            <p class="group-form-error" role="alert" data-testid={`${testid}-error`}>
              {error}
            </p>
          )}
          <div class="dialog-actions group-dialog-actions">
            <button type="button" data-testid={`${testid}-cancel`} onClick={onCancel}>
              {cancelLabel ?? t("dialog.cancel", "Cancel")}
            </button>
            <button type="submit" data-testid={`${testid}-confirm`} disabled={confirmDisabled}>
              {confirm}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** A group name input that takes the focus when the dialog opens. */
export function NameField({
  label,
  value,
  onInput,
}: {
  label: string;
  value: string;
  onInput: (v: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <label class="group-field">
      <span>{label}</span>
      <input
        ref={ref}
        type="text"
        class="field"
        data-testid="group-name-input"
        autocomplete="off"
        spellcheck={false}
        value={value}
        onInput={(e) => onInput(e.currentTarget.value)}
      />
    </label>
  );
}

/** The list of places a note or group can go. */
export function TargetField({
  label,
  choices,
  value,
  onChange,
}: {
  label: string;
  choices: readonly GroupChoice[];
  value: GroupPath;
  onChange: (v: GroupPath) => void;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => ref.current?.focus(), []);
  return (
    <label class="group-field">
      <span>{label}</span>
      <select
        ref={ref}
        class="field"
        data-testid="group-target"
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
      >
        {choices.map((c) => (
          <option key={c.path} value={c.path}>
            {c.label ?? t("group.topLevel", "Top level (no group)")}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A whole number input that takes the focus when the dialog opens (the pin priority of a group). */
export function NumberField({
  label,
  hint,
  value,
  min,
  max,
  onInput,
}: {
  label: string;
  hint: string;
  value: string;
  min: number;
  max: number;
  onInput: (v: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <label class="group-field">
      <span>{label}</span>
      <input
        ref={ref}
        type="number"
        class="field"
        data-testid="group-pin-input"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        autocomplete="off"
        value={value}
        onInput={(e) => onInput(e.currentTarget.value)}
      />
      <small class="group-field-hint">{hint}</small>
    </label>
  );
}
