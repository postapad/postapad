import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { formatShortcut } from "../commands/keymap";
import { isMac } from "../commands/platform";
import { getSettings, setSettings, subscribeSettings } from "../settings";
import { LABEL_COLORS, type LabelColor, type LabelDef } from "../settings/schema";
import {
  MAX_SLOTS,
  addLabel,
  checkLabelName,
  moveLabel,
  recolorLabel,
  removeLabel,
  renameLabel,
  type NameCheck,
} from "./defs";
import { setLabelsDialogOpen, useLabelsDialogOpen } from "./ui";
import "./labels.css";

const colorName = (c: LabelColor): string =>
  ({
    red: t("label.color.red", "Red"),
    orange: t("label.color.orange", "Orange"),
    yellow: t("label.color.yellow", "Yellow"),
    green: t("label.color.green", "Green"),
    blue: t("label.color.blue", "Blue"),
    purple: t("label.color.purple", "Purple"),
    gray: t("label.color.gray", "Gray"),
  })[c];

const problem = (c: NameCheck): string =>
  c === "empty"
    ? t("label.err.empty", "Enter a name.")
    : c === "invalid"
      ? t("label.err.invalid", "A name cannot contain [ ] or line breaks.")
      : t("label.err.duplicate", "That name is already used.");

function save(defs: LabelDef[]): void {
  setSettings({ labels: defs });
}

/** Native modal dialog. Name fields commit on `change` (Enter or blur), never per keystroke, so a Korean IME
 * composition is never cut in half by a re-render. */
export function LabelsDialog() {
  useLang();
  const open = useLabelsDialogOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const [defs, setDefs] = useState<LabelDef[]>(getSettings().labels);
  const [error, setError] = useState("");
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<LabelColor>("blue");
  const mac = isMac();

  useEffect(() => subscribeSettings((s) => setDefs(s.labels)), []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setError("");
      el.showModal();
    }
    if (!open && el.open) el.close();
  }, [open]);

  const rename = (i: number, input: HTMLInputElement) => {
    const check = checkLabelName(defs, input.value, i);
    if (check !== "ok") {
      setError(problem(check));
      input.value = defs[i]!.name;
      return;
    }
    setError("");
    save(renameLabel(defs, i, input.value));
  };
  const add = () => {
    const check = checkLabelName(defs, newName);
    if (check !== "ok") {
      setError(problem(check));
      return;
    }
    setError("");
    save(addLabel(defs, newName, newColor));
    setNewName("");
  };

  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="labels-dialog"
      aria-labelledby="labels-title"
      onClose={() => setLabelsDialogOpen(false)}
    >
      {open && (
        <div class="dialog-body labels-dialog">
          <h2 id="labels-title">{t("label.dialog.title", "Label definitions")}</h2>
          <p class="dialog-note">
            {t(
              "label.dialog.note",
              "Only these names are labels when written as [name]. The first {n} get a shortcut. Renaming or removing a label does not change your notes: text using the old name stays as it is and is no longer shown as a label.",
              { n: MAX_SLOTS },
            )}
          </p>
          <ul class="label-defs" data-testid="label-defs">
            {defs.map((d, i) => (
              <li class="label-def" key={`${i}:${d.name}`} data-testid="label-def">
                <kbd class="label-slot">
                  {i < MAX_SLOTS ? formatShortcut(`Mod+Shift+${i + 1}`, mac) : "-"}
                </kbd>
                <input
                  type="text"
                  value={d.name}
                  aria-label={t("label.field.name", "Label name")}
                  data-testid="label-name"
                  onChange={(e) => rename(i, e.currentTarget)}
                />
                <select
                  value={d.color}
                  aria-label={t("label.field.color", "Colour")}
                  data-testid="label-color"
                  onChange={(e) => save(recolorLabel(defs, i, e.currentTarget.value as LabelColor))}
                >
                  {LABEL_COLORS.map((c) => (
                    <option key={c} value={c}>
                      {colorName(c)}
                    </option>
                  ))}
                </select>
                <span class={`label-swatch label-swatch-${d.color}`} aria-hidden="true" />
                <button
                  type="button"
                  disabled={i === 0}
                  aria-label={t("label.move.up", "Move up")}
                  data-testid="label-up"
                  onClick={() => save(moveLabel(defs, i, i - 1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  disabled={i === defs.length - 1}
                  aria-label={t("label.move.down", "Move down")}
                  data-testid="label-down"
                  onClick={() => save(moveLabel(defs, i, i + 1))}
                >
                  ↓
                </button>
                <button
                  type="button"
                  data-testid="label-remove"
                  onClick={() => save(removeLabel(defs, i))}
                >
                  {t("label.remove", "Remove")}
                </button>
              </li>
            ))}
          </ul>
          <div class="label-add">
            <input
              type="text"
              value={newName}
              placeholder={t("label.add.placeholder", "New label name")}
              aria-label={t("label.add.placeholder", "New label name")}
              data-testid="label-new-name"
              onInput={(e) => setNewName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  add();
                }
              }}
            />
            <select
              value={newColor}
              aria-label={t("label.field.color", "Colour")}
              onChange={(e) => setNewColor(e.currentTarget.value as LabelColor)}
            >
              {LABEL_COLORS.map((c) => (
                <option key={c} value={c}>
                  {colorName(c)}
                </option>
              ))}
            </select>
            <button type="button" data-testid="label-add" onClick={add}>
              {t("label.add", "Add")}
            </button>
          </div>
          <p class="label-error" role="alert" data-testid="label-error">
            {error}
          </p>
          <div class="dialog-actions">
            <button type="button" autofocus onClick={() => setLabelsDialogOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
