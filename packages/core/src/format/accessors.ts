// Read accessors for the note style and organization keys (FORMAT.md §3.3, §3.6): what the
// app shows for `topics`, `color`, `shape`, `code`, `pinned` and `archived`, and the AI chat a
// note was saved from (`ai-chat`). They read a `KnownMetadata` (from `parseNote` or a storage
// summary) and never change text; writes go through `updateMetadata`, which keeps every other
// byte. Pure TypeScript: no DOM, Node or Electron APIs.

import { DEFAULT_NOTE_COLOR, DEFAULT_NOTE_SHAPE, NOTE_COLORS, NOTE_SHAPES } from "./constants";
import { normalizeTopics, topicKey } from "./parse";
import type { CodeMode, KnownMetadata, NoteColor, NoteShape, Ulid } from "./types";

const COLORS = new Set<string>(NOTE_COLORS);
const SHAPES = new Set<string>(NOTE_SHAPES);

/** The color to show: the stored name when it is a defined color, else the default (§3.6). */
export function noteColor(metadata: KnownMetadata): NoteColor {
  const c = metadata.color;
  return c !== undefined && COLORS.has(c) ? (c as NoteColor) : DEFAULT_NOTE_COLOR;
}

/** The shape to show: the stored name when it is a defined shape, else the default (§3.6). */
export function noteShape(metadata: KnownMetadata): NoteShape {
  const s = metadata.shape;
  return s !== undefined && SHAPES.has(s) ? (s as NoteShape) : DEFAULT_NOTE_SHAPE;
}

/**
 * Whole-note code mode (§3.3): `false` = normal note, `true` = monospace without
 * highlighting, a string = that language id. An empty string counts as `false`.
 */
export function noteCodeMode(metadata: KnownMetadata): CodeMode {
  const c = metadata.code;
  return c === undefined || c === "" ? false : c;
}

/**
 * Whether the note is a code note (§3.3): `code` is `true` or a non-empty language id. Its body is code,
 * so the Markdown body conventions of §6 (checkboxes, labels, links) do not apply to it.
 */
export function isCodeNote(metadata: KnownMetadata): boolean {
  return noteCodeMode(metadata) !== false;
}

export function isPinned(metadata: KnownMetadata): boolean {
  return metadata.pinned === true;
}

export function isArchived(metadata: KnownMetadata): boolean {
  return metadata.archived === true;
}

/** The note's topics in file order, first spelling of each (§3.3); `[]` when none. */
export function noteTopics(metadata: KnownMetadata): readonly string[] {
  return metadata.topics ?? [];
}

/** Whether the note has `topic`, compared by `topicKey` (trim, NFC, case folding). */
export function hasTopic(metadata: KnownMetadata, topic: string): boolean {
  const k = topicKey(topic);
  return k !== "" && noteTopics(metadata).some((t) => topicKey(t) === k);
}

/**
 * `topics` with `topic` appended (trimmed) unless an equal topic is already there; the
 * existing spelling wins. The result is the value for `updateMetadata({ topics })`.
 */
export function withTopic(topics: readonly string[], topic: string): string[] {
  return normalizeTopics([...topics, topic]);
}

/**
 * `topics` without every topic equal to `topic`. An empty result removes the key when
 * passed to `updateMetadata({ topics })` (§3.3).
 */
export function withoutTopic(topics: readonly string[], topic: string): string[] {
  const k = topicKey(topic);
  return normalizeTopics(topics.filter((t) => topicKey(t) !== k));
}

/**
 * The id of the AI chat the note was saved from (`ai-chat`, §3.3), upper-cased, or `null` when the
 * key is absent or its value is not a ULID. Written with `updateMetadata({ "ai-chat": id })` or
 * `createNoteText({ ..., "ai-chat": id })`; `null` in a patch removes the key.
 */
export function noteAiChatId(metadata: KnownMetadata): Ulid | null {
  const id = metadata["ai-chat"];
  return id === undefined ? null : (id.toUpperCase() as Ulid);
}
