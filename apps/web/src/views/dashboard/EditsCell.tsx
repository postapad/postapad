// Edits (sparkline) column. Placeholder: TD-06 replaces the bodies.
/* eslint-disable @typescript-eslint/no-unused-vars -- placeholder: the owning task fills the body */
import type { JSX } from "preact";
import type { NoteEntry } from "../../notes/model";
import { editsVisible } from "./edits";

export function useEditsVisible(): boolean {
  return editsVisible();
}
export function EditsHeader(): JSX.Element | null {
  return null;
}
export function EditsCell(_p: { entry: NoteEntry }): JSX.Element | null {
  return null;
}
