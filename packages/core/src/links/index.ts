// Link model (docs/FORMAT.md §6.3, link convention 1).
export * from "./types";
export { findEmbeds, findLinks, findNoteEmbeds, findNoteLinks } from "./find";
export {
  formatEmbed,
  formatNoteLink,
  formatQuote,
  isOpenableUrl,
  parseEmbedInside,
  parseEmbedKind,
  parseNoteLinkInside,
  unescapeMarkdown,
  type EmbedInside,
  type FormatNoteLinkOptions,
  type NoteLinkParts,
} from "./syntax";
export { createBacklinkIndex } from "./backlinks";
export {
  MAX_EMBED_DEPTH,
  MAX_EXPANDED_EMBEDS,
  createFlattenVault,
  embedContent,
  flattenBody,
  flattenNote,
  noteSection,
  noteSectionRange,
  type EmbedSkipReason,
  type FlattenNote,
  type FlattenResult,
  type FlattenVault,
  type SkippedEmbed,
} from "./flatten";
export { noteOutline, type OutlineItem } from "./outline";
export {
  duplicateTitles,
  orphanKeys,
  wantedTargets,
  type DuplicateTitle,
  type TitledNote,
  type WantedTarget,
} from "./maintenance";
