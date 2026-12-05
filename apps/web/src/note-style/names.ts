// Display names of the colour and shape presets. Every name is a literal t() call so the i18n extraction sees it.
import type { NoteColor, NoteShape } from "@postapad/core";
import { t } from "../i18n";

export function colorName(c: NoteColor): string {
  switch (c) {
    case "yellow":
      return t("noteStyle.color.yellow", "Yellow");
    case "orange":
      return t("noteStyle.color.orange", "Orange");
    case "red":
      return t("noteStyle.color.red", "Red");
    case "pink":
      return t("noteStyle.color.pink", "Pink");
    case "purple":
      return t("noteStyle.color.purple", "Purple");
    case "blue":
      return t("noteStyle.color.blue", "Blue");
    case "teal":
      return t("noteStyle.color.teal", "Teal");
    case "green":
      return t("noteStyle.color.green", "Green");
    default:
      return t("noteStyle.color.gray", "Gray");
  }
}

export function shapeName(s: NoteShape): string {
  switch (s) {
    case "rounded":
      return t("noteStyle.shape.rounded", "Rounded");
    case "circle":
      return t("noteStyle.shape.circle", "Circle");
    default:
      return t("noteStyle.shape.square", "Square");
  }
}

/** Whether a note's colour or shape differs from the default (only those get a badge in the list). */
export function hasCustomStyle(e: { color: NoteColor; shape: NoteShape }): boolean {
  return e.color !== "yellow" || e.shape !== "square";
}

/** Spoken/tooltip description of a style: both parts in words, so the meaning is never colour only. */
export function styleLabel(e: { color: NoteColor; shape: NoteShape }): string {
  return t("noteStyle.badge", "{color}, {shape}", {
    color: colorName(e.color),
    shape: shapeName(e.shape),
  });
}
