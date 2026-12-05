// Attachments of a note and the embeds that show them (docs/FORMAT.md §6.5). The embed syntax is
// scanned with the links (`findEmbeds`, `formatEmbed` in ../links); this module names attachments.
export {
  attachmentNameFor,
  isValidAttachmentName,
  matchAttachment,
  uniqueAttachmentName,
} from "./names";
