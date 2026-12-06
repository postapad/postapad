// Pure model of the sticky boards kept on this device: several boards, each with its own stickers (places, sizes,
// groups), one of them active, and deleted boards that wait in a trash until they are restored. Boards are
// independent of note groups and of pinning: any note can be on any number of boards. Nothing here touches a note.
import { parseGroups, type Groups } from "./groups";
import { parsePositions, type Positions } from "./layout";

export interface Board {
  id: string;
  /** Empty: the board shows the default name. */
  name: string;
  items: Positions;
  groups: Groups;
}
export interface BoardsState {
  active: string;
  boards: Board[];
  trash: Board[];
}
export const BOARDS_VERSION = 3;
export const MAX_NAME = 80;

export const cleanName = (name: string): string =>
  name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME);

export function emptyBoard(id: string, name = ""): Board {
  return { id, name, items: {}, groups: {} };
}
export const initialState = (): BoardsState => ({
  active: "b1",
  boards: [emptyBoard("b1")],
  trash: [],
});

/** An id no board (shown or deleted) has yet. */
export function nextBoardId(s: BoardsState): string {
  const used = new Set([...s.boards, ...s.trash].map((b) => b.id));
  for (let i = s.boards.length + s.trash.length + 1; ; i++) if (!used.has(`b${i}`)) return `b${i}`;
}

function parseBoard(v: unknown): Board | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id === "") return null;
  const items = parsePositions(JSON.stringify({ items: r.items }));
  return {
    id: r.id,
    name: typeof r.name === "string" ? cleanName(r.name) : "",
    items,
    groups: parseGroups(r.groups, items),
  };
}

/** Reads the stored JSON field by field. The older single-board form becomes the one board; unusable input gives an empty board. */
export function parseBoards(raw: string | null | undefined): BoardsState {
  if (!raw) return initialState();
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return initialState();
  }
  if (typeof v !== "object" || v === null) return initialState();
  const r = v as Record<string, unknown>;
  if (!Array.isArray(r.boards)) {
    const items = parsePositions(raw);
    return {
      active: "b1",
      boards: [{ ...emptyBoard("b1"), items, groups: parseGroups(r.groups, items) }],
      trash: [],
    };
  }
  const seen = new Set<string>();
  const take = (list: unknown): Board[] =>
    (Array.isArray(list) ? list : []).flatMap((x) => {
      const b = parseBoard(x);
      if (!b || seen.has(b.id)) return [];
      seen.add(b.id);
      return [b];
    });
  const boards = take(r.boards);
  const trash = take(r.trash);
  if (boards.length === 0) boards.push(emptyBoard(nextBoardId({ active: "", boards, trash })));
  const active = boards.some((b) => b.id === r.active) ? (r.active as string) : boards[0]!.id;
  return { active, boards, trash };
}

export function serializeBoards(s: BoardsState): string {
  return JSON.stringify({ v: BOARDS_VERSION, active: s.active, boards: s.boards, trash: s.trash });
}

export const activeBoard = (s: BoardsState): Board =>
  s.boards.find((b) => b.id === s.active) ?? s.boards[0]!;

export function createBoard(s: BoardsState, name: string): BoardsState {
  const id = nextBoardId(s);
  return { ...s, active: id, boards: [...s.boards, emptyBoard(id, cleanName(name))] };
}
export function renameBoard(s: BoardsState, id: string, name: string): BoardsState {
  const n = cleanName(name);
  if (!s.boards.some((b) => b.id === id && b.name !== n)) return s;
  return { ...s, boards: s.boards.map((b) => (b.id === id ? { ...b, name: n } : b)) };
}
export function switchBoard(s: BoardsState, id: string): BoardsState {
  return id === s.active || !s.boards.some((b) => b.id === id) ? s : { ...s, active: id };
}
/** Moves a board to the trash; the last board stays. Nothing is deleted. */
export function trashBoard(s: BoardsState, id: string): BoardsState {
  const b = s.boards.find((x) => x.id === id);
  if (!b || s.boards.length < 2) return s;
  const boards = s.boards.filter((x) => x.id !== id);
  return { active: s.active === id ? boards[0]!.id : s.active, boards, trash: [...s.trash, b] };
}
export function restoreBoard(s: BoardsState, id: string): BoardsState {
  const b = s.trash.find((x) => x.id === id);
  if (!b) return s;
  return { active: b.id, boards: [...s.boards, b], trash: s.trash.filter((x) => x.id !== id) };
}
