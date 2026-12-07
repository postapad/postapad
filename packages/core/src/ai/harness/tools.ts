// The harness tools: read-only views of the vault through a `VaultReader`, with the reading budget applied and a
// record of exactly which note text was shown (citations are verified against it).
import { splitNoteSource } from "../../format/parse";
import { abortedError } from "../adapters/sse";
import { noteOutline } from "../../links/outline";
import type { AbortSignalLike, AiToolDef } from "../types";
import type { VaultNoteText, VaultReader } from "./types";

export const HARNESS_TOOL_NAMES = [
  "search_notes",
  "read_note",
  "outline",
  "list_labels",
  "notes_with_label",
] as const;
export type HarnessToolName = (typeof HARNESS_TOOL_NAMES)[number];

const SEARCH_LIMIT = { def: 8, max: 20 };
const LABEL_NOTES_LIMIT = { def: 20, max: 50 };
const MAX_LABELS = 200;
const MAX_SNIPPET = 160;
const MAX_QUERY = 200;
const MAX_ID = 64;

const intProp = (description: string, minimum: number, maximum?: number): object => ({
  type: "integer",
  description,
  minimum,
  ...(maximum === undefined ? {} : { maximum }),
});

/** Definitions sent to the model, in a fixed order (stable request prefix, deterministic runs). */
export const HARNESS_TOOLS: readonly AiToolDef[] = [
  {
    name: "search_notes",
    description:
      "Search the user's notes by words (title and text). Returns note ids, titles and a short snippet, best match first.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for." },
        limit: intProp(`Most notes to return (default ${SEARCH_LIMIT.def}).`, 1, SEARCH_LIMIT.max),
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_note",
    description:
      "Read the text of one note by id, optionally only lines from_line..to_line (1-based, inclusive). Long notes come back in parts; the header says how to continue. Only text read with this tool can be cited.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The note id." },
        from_line: intProp("First line to read (default 1).", 1),
        to_line: intProp("Last line to read (default: the end).", 1),
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "outline",
    description: "The headings of one note with their line numbers, to choose which lines to read.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The note id." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_labels",
    description: "All labels used in the notes, with the number of notes that carry each.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "notes_with_label",
    description: "The notes that carry a label (ids and titles).",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "The label name, without brackets." },
        limit: intProp(
          `Most notes to return (default ${LABEL_NOTES_LIMIT.def}).`,
          1,
          LABEL_NOTES_LIMIT.max,
        ),
      },
      required: ["label"],
      additionalProperties: false,
    },
  },
];

/** What one tool call produced. `chars` = vault text it put in the result (counts against the reading budget). */
export interface ToolOutcome {
  content: string;
  isError: boolean;
  chars: number;
}

/** A note as the session knows it: its body lines and which lines were shown to the model. */
interface SeenNote {
  id: string;
  title: string;
  lines: string[];
  /** Line count of the frontmatter (outline lines are shifted by it). */
  offset: number;
  source: string;
  /** Lines shown whole: 0-based inclusive ranges, unmerged. */
  shown: [number, number][];
  /** Starts of lines too long for one read (only this part was shown). */
  partial: string[];
}

const noteKey = (id: string): string => id.trim().toUpperCase();

const splitLines = (s: string): string[] => s.split(/\r\n|\r|\n/u);

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/gu, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

class InputError extends Error {}

function str(input: Record<string, unknown>, key: string, max: number): string {
  const v = input[key];
  if (typeof v !== "string" || v.trim() === "") throw new InputError(`"${key}" must be a text.`);
  if (v.length > max) throw new InputError(`"${key}" is longer than ${max} characters.`);
  return v.trim();
}

function int(
  input: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  def: number | null,
): number | null {
  const v = input[key];
  if (v === undefined || v === null) return def;
  // Weak models send numbers as strings; accept a plain integer text.
  const n = typeof v === "string" && /^\s*\d+\s*$/u.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n)) {
    throw new InputError(`"${key}" must be a whole number.`);
  }
  return Math.min(max, Math.max(min, n));
}

function noExtra(input: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(input)
    .filter((k) => !allowed.includes(k))
    .sort();
  if (extra.length > 0) throw new InputError(`Unknown field(s): ${extra.join(", ")}.`);
}

/**
 * The tool side of one run: answers calls in the order given, keeps the reading budget and remembers the text
 * shown per note. Never writes anything.
 */
export class VaultToolSession {
  private readonly notes = new Map<string, SeenNote>();
  /** Notes fetched for `outline` only (not shown, so not citable). */
  private readonly fetched = new Map<string, SeenNote>();
  private used = 0;

  constructor(
    private readonly reader: VaultReader,
    private readonly maxReadChars: number,
    private readonly maxCharsPerRead: number,
  ) {}

  /** Vault text put into results so far. */
  get readChars(): number {
    return this.used;
  }

  get readLeft(): number {
    return Math.max(0, this.maxReadChars - this.used);
  }

  /** Runs one call. Bad input and reader failures become error results; only an abort rejects. */
  async run(
    name: string,
    input: Record<string, unknown> | null,
    signal: AbortSignalLike,
  ): Promise<ToolOutcome> {
    if (!(HARNESS_TOOL_NAMES as readonly string[]).includes(name)) {
      return this.fail(`Unknown tool "${name}". Tools: ${HARNESS_TOOL_NAMES.join(", ")}.`);
    }
    if (input === null) return this.fail("Invalid input: the arguments must be a JSON object.");
    try {
      switch (name as HarnessToolName) {
        case "search_notes":
          return await this.search(input, signal);
        case "read_note":
          return await this.read(input, signal);
        case "outline":
          return await this.outline(input, signal);
        case "list_labels":
          return await this.labels(input, signal);
        case "notes_with_label":
          return await this.withLabel(input, signal);
      }
    } catch (e) {
      if (signal.aborted) throw abortedError();
      if (e instanceof InputError) return this.fail(`Invalid input: ${e.message}`);
      const msg = e instanceof Error && e.message !== "" ? e.message : "unknown error";
      return this.fail(`The vault could not be read: ${oneLine(msg, 200)}`);
    }
  }

  /**
   * Notes the user attached to the conversation: their text counts as shown (so citations of it verify) without
   * using the reading budget. `text` is the body as it was sent.
   */
  preseed(notes: readonly VaultNoteText[]): void {
    for (const n of notes) {
      const lines = splitLines(n.text);
      this.notes.set(noteKey(n.id), {
        id: n.id,
        title: n.title,
        lines,
        offset: 0,
        source: n.text,
        shown: [[0, lines.length - 1]],
        partial: [],
      });
    }
  }

  /** The note as read in this run (any part shown), or undefined. */
  seen(id: string): { title: string; shownText: string } | undefined {
    const n = this.notes.get(noteKey(id));
    if (!n || (n.shown.length === 0 && n.partial.length === 0)) return undefined;
    return { title: n.title, shownText: shownText(n) };
  }

  private fail(content: string): ToolOutcome {
    return { content, isError: true, chars: 0 };
  }

  /** Cuts `text` to what the reading budget still allows; `chars` counts what was kept. */
  private spend(text: string): { text: string; cut: boolean } {
    const left = this.readLeft;
    if (text.length <= left) {
      this.used += text.length;
      return { text, cut: false };
    }
    this.used += left;
    return { text: text.slice(0, left), cut: true };
  }

  private async load(id: string, signal: AbortSignalLike): Promise<SeenNote | null> {
    const key = noteKey(id);
    const known = this.notes.get(key) ?? this.fetched.get(key);
    if (known) return known;
    const rec = await this.reader.readNote(id, signal);
    if (rec === null) return null;
    const body = splitNoteSource(rec.text).body;
    const head = rec.text.slice(0, rec.text.length - body.length);
    const note: SeenNote = {
      id: rec.id,
      title: rec.title,
      lines: splitLines(body),
      offset: head === "" ? 0 : splitLines(head).length - 1,
      source: rec.text,
      shown: [],
      partial: [],
    };
    this.fetched.set(key, note);
    return note;
  }

  private async search(i: Record<string, unknown>, signal: AbortSignalLike): Promise<ToolOutcome> {
    noExtra(i, ["query", "limit"]);
    const query = str(i, "query", MAX_QUERY);
    const limit = int(i, "limit", 1, SEARCH_LIMIT.max, SEARCH_LIMIT.def)!;
    if (this.readLeft === 0) return this.fail("Not run: the reading budget is used up.");
    const hits = (await this.reader.search(query, limit, signal)).slice(0, limit);
    if (hits.length === 0)
      return { content: `No notes match "${query}".`, isError: false, chars: 0 };
    const rows = hits.map((h) => {
      const snip = oneLine(h.snippet, MAX_SNIPPET);
      return `- ${h.id} | ${oneLine(h.title, 120)}${snip === "" ? "" : ` | ${snip}`}`;
    });
    return this.listing(`${hits.length} note(s) match "${query}":`, rows);
  }

  private async read(i: Record<string, unknown>, signal: AbortSignalLike): Promise<ToolOutcome> {
    noExtra(i, ["id", "from_line", "to_line"]);
    const id = str(i, "id", MAX_ID);
    const from = int(i, "from_line", 1, Number.MAX_SAFE_INTEGER, 1)!;
    const to = int(i, "to_line", 1, Number.MAX_SAFE_INTEGER, null);
    if (this.readLeft === 0) return this.fail("Not run: the reading budget is used up.");
    const note = await this.load(id, signal);
    if (note === null) return this.fail(`No note has the id "${id}".`);
    const total = note.lines.length;
    if (from > total)
      return this.fail(`The note has ${total} line(s); from_line ${from} is past the end.`);
    const last = Math.min(total, to ?? total);
    if (last < from) return this.fail("to_line is before from_line.");
    // Whole lines, until the per-read cap or the run's budget.
    const cap = Math.min(this.maxCharsPerRead, this.readLeft);
    const kept: string[] = [];
    let size = 0;
    let cutLine = false;
    for (let n = from - 1; n < last; n++) {
      const line = note.lines[n]!;
      const add = line.length + (kept.length > 0 ? 1 : 0);
      if (size + add > cap) {
        if (kept.length === 0) {
          kept.push(line.slice(0, cap)); // one very long line: only its start fits
          cutLine = true;
        }
        break;
      }
      kept.push(line);
      size += add;
    }
    const end = from - 1 + kept.length; // 1-based last line (at least partly) shown
    const text = kept.join("\n");
    this.used += text.length;
    this.notes.set(noteKey(note.id), note);
    if (cutLine) note.partial.push(text);
    else note.shown.push([from - 1, end - 1]);
    const more =
      end < last || cutLine
        ? ` (cut at the reading limit; continue with from_line=${end + 1})`
        : "";
    const header = `Note ${note.id}: ${oneLine(note.title, 120)}\nLines ${from}-${end} of ${total}${more}\n---\n`;
    return { content: header + text, isError: false, chars: text.length };
  }

  private async outline(i: Record<string, unknown>, signal: AbortSignalLike): Promise<ToolOutcome> {
    noExtra(i, ["id"]);
    const id = str(i, "id", MAX_ID);
    if (this.readLeft === 0) return this.fail("Not run: the reading budget is used up.");
    const note = await this.load(id, signal);
    if (note === null) return this.fail(`No note has the id "${id}".`);
    const rows = noteOutline(note.source).map(
      (h) => `- line ${h.line - note.offset + 1}: ${"#".repeat(h.level)} ${oneLine(h.text, 120)}`,
    );
    const head = `Outline of ${note.id}: ${oneLine(note.title, 120)} (${note.lines.length} lines)`;
    if (rows.length === 0) return { content: `${head}\nNo headings.`, isError: false, chars: 0 };
    return this.listing(head, rows);
  }

  private async labels(i: Record<string, unknown>, signal: AbortSignalLike): Promise<ToolOutcome> {
    noExtra(i, []);
    if (this.readLeft === 0) return this.fail("Not run: the reading budget is used up.");
    const all = [...(await this.reader.listLabels(signal))].sort(
      (a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    if (all.length === 0) return { content: "No labels are used.", isError: false, chars: 0 };
    const rows = all.slice(0, MAX_LABELS).map((l) => `- ${oneLine(l.name, 64)} (${l.count})`);
    const more = all.length > MAX_LABELS ? ` (the ${MAX_LABELS} most used)` : "";
    return this.listing(`${all.length} label(s)${more}:`, rows);
  }

  private async withLabel(
    i: Record<string, unknown>,
    signal: AbortSignalLike,
  ): Promise<ToolOutcome> {
    noExtra(i, ["label", "limit"]);
    const label = str(i, "label", 64).replace(/^\[(.*)\]$/u, "$1");
    const limit = int(i, "limit", 1, LABEL_NOTES_LIMIT.max, LABEL_NOTES_LIMIT.def)!;
    if (this.readLeft === 0) return this.fail("Not run: the reading budget is used up.");
    const notes = (await this.reader.notesWithLabel(label, limit, signal)).slice(0, limit);
    if (notes.length === 0) {
      return { content: `No notes carry the label "${label}".`, isError: false, chars: 0 };
    }
    const rows = notes.map((n) => `- ${n.id} | ${oneLine(n.title, 120)}`);
    return this.listing(`${notes.length} note(s) with the label "${label}":`, rows);
  }

  /** A header plus rows, the rows cut to the reading budget (whole rows). */
  private listing(header: string, rows: string[]): ToolOutcome {
    const body = rows.join("\n");
    const { text, cut } = this.spend(body);
    if (!cut) return { content: `${header}\n${body}`, isError: false, chars: body.length };
    const whole = text.lastIndexOf("\n");
    const kept = whole < 0 ? "" : text.slice(0, whole);
    return {
      content: `${header}\n${kept}${kept === "" ? "" : "\n"}(cut at the reading limit)`,
      isError: false,
      chars: text.length,
    };
  }
}

/** The text of a note that was shown: merged line ranges, joined by a blank-line gap marker. */
function shownText(n: SeenNote): string {
  const ranges = [...n.shown].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const parts = merged.map(([a, b]) => n.lines.slice(a, b + 1).join("\n"));
  // A separator no note text contains, so a quote never spans two shown parts.
  return [...parts, ...n.partial].join("\n\u0000\n");
}
