// Phone card list (container < 448 px). Placeholder: TD-07 replaces the body; until then the table is used.
import type { JSX } from "preact";
import type { NoteEntry } from "../../notes/model";
import { Table } from "./Table";

export function CardList(p: { rows: readonly NoteEntry[] }): JSX.Element {
  return <Table rows={p.rows} />;
}
