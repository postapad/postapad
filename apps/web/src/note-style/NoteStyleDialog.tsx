// Colour and shape picker for one note. Two radio groups (arrow keys move inside a group, Tab leaves it); every
// option shows its name as text next to its swatch. The choice is written once, on "Apply".
import { NOTE_COLORS, NOTE_SHAPES } from "@postapad/core";
import type { NoteColor, NoteShape } from "@postapad/core";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { FormDialog } from "../sidebar/dialogs";
import { setNoteStyle } from "../notes/store";
import { Swatch } from "./NoteBadge";
import { colorName, shapeName } from "./names";
import { onNoteStyleRequest, type NoteStyleRequest } from "./request";
import "./note-style.css";

export function NoteStyleDialog() {
  useLang();
  const [req, setReq] = useState<NoteStyleRequest | null>(null);
  const [color, setColor] = useState<NoteColor>("yellow");
  const [shape, setShape] = useState<NoteShape>("square");
  const [error, setError] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onNoteStyleRequest((r) => {
      setError(null);
      setColor(r.color);
      setShape(r.shape);
      setReq(r);
    });
    return () => onNoteStyleRequest(null);
  }, []);

  // Focus the selected colour when the dialog opens.
  useEffect(() => {
    if (req)
      body.current?.querySelector<HTMLInputElement>("input[name=note-color]:checked")?.focus();
  }, [req]);

  // The opener gets the focus back once the dialog is really closed (WebKit ignores focus() while it is modal).
  const restore = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (req === null && restore.current) {
      restore.current.focus();
      restore.current = null;
    }
  }, [req]);
  const close = () => {
    restore.current = req?.opener ?? null;
    setReq(null);
  };
  return (
    <FormDialog
      open={req !== null}
      testid="note-style-dialog"
      title={t("noteStyle.title", "Note color and shape")}
      confirm={t("noteStyle.apply", "Apply")}
      error={error}
      onCancel={close}
      onSubmit={() => {
        if (!req) return;
        const change = {
          ...(color !== req.color && { color }),
          ...(shape !== req.shape && { shape }),
        };
        if (!("color" in change) && !("shape" in change)) {
          close();
          return;
        }
        setNoteStyle(req.id, change).then(close, (err: unknown) => {
          console.warn("could not change the note style", err);
          setError(t("noteStyle.error", "The note could not be changed. Nothing was lost."));
        });
      }}
    >
      <div ref={body}>
        <fieldset class="style-group" data-testid="note-style-colors">
          <legend>{t("noteStyle.color", "Color")}</legend>
          {NOTE_COLORS.map((c) => (
            <label key={c} class="style-option">
              <input
                type="radio"
                name="note-color"
                value={c}
                checked={color === c}
                data-testid={`note-color-${c}`}
                onChange={() => setColor(c)}
              />
              <Swatch color={c} shape={shape} />
              <span>{colorName(c)}</span>
            </label>
          ))}
        </fieldset>
        <fieldset class="style-group" data-testid="note-style-shapes">
          <legend>{t("noteStyle.shape", "Shape")}</legend>
          {NOTE_SHAPES.map((s) => (
            <label key={s} class="style-option">
              <input
                type="radio"
                name="note-shape"
                value={s}
                checked={shape === s}
                data-testid={`note-shape-${s}`}
                onChange={() => setShape(s)}
              />
              <Swatch color={color} shape={s} />
              <span>{shapeName(s)}</span>
            </label>
          ))}
        </fieldset>
      </div>
    </FormDialog>
  );
}
