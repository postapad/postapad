// The shape of a demo vault: a handful of neutral notes written for the demo (nothing taken from anyone's notes).

export interface SampleNote {
  /** Upper-case ULID written in the note's frontmatter, so `[[links]]` between samples resolve. */
  id: string;
  group: string;
  /** How long ago the note was last changed, in days (gives the dashboard and the sort some variety). */
  ageDays: number;
  text: string;
}

export interface SampleLabel {
  name: string;
  color: string;
}

export interface SampleVault {
  notes: SampleNote[];
  labels: SampleLabel[];
  /** The note open at the start. */
  welcomeId: string;
  /** The note shown with the panels (it has a link coming in). */
  panelsId: string;
  /** Notes with a place on the board: id, then x and y. */
  board: [id: string, x: number, y: number][];
}

export const sampleId = (n: number): string => `01JFD3Q8ZK7W2N5V9XGMRT4B0${n}`;

const pad = (n: number): string => String(n).padStart(2, "0");
/** A date `offset` days from today, as YYYY-MM-DD. */
export function day(offset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
