// Keyboard on the table and the dashboard commands. Placeholder: TD-05 replaces the bodies.
/* eslint-disable @typescript-eslint/no-unused-vars -- placeholder: the owning task fills the body */
import type { NoteEntry } from "../../notes/model";

export function handleTableKey(
  _e: KeyboardEvent,
  _ctx: { rows: readonly NoteEntry[]; cursor: number; pageRows: number },
): boolean {
  return false;
}
export function registerDashboardCommands(): void {
  // TD-05 registers dashboard.pin here.
}
