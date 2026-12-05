// Link model (docs/FORMAT.md §6.3, link convention 1).
export * from "./types";
export { findLinks, findNoteLinks } from "./find";
export {
  formatNoteLink,
  formatQuote,
  isOpenableUrl,
  parseNoteLinkInside,
  unescapeMarkdown,
  type FormatNoteLinkOptions,
  type NoteLinkParts,
} from "./syntax";
export { createBacklinkIndex } from "./backlinks";
