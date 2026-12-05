// Link model (docs/FORMAT.md §6.3, link convention 1).
export * from "./types";
export { findEmbeds, findLinks, findNoteLinks } from "./find";
export {
  formatEmbed,
  formatNoteLink,
  formatQuote,
  isOpenableUrl,
  parseEmbedInside,
  parseNoteLinkInside,
  unescapeMarkdown,
  type FormatNoteLinkOptions,
  type NoteLinkParts,
} from "./syntax";
export { createBacklinkIndex } from "./backlinks";
