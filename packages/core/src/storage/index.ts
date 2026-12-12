// Storage contract and the in-memory backend. The conformance suite is a separate
// entry point (`@postapad/core/storage/conformance`) so apps do not bundle it.
export type * from "./types";
export * from "./topic-index";
export * from "./topic-suggest";
export * from "./groups";
export * from "./group-overview";
export * from "./errors";
export * from "./memory";
export {
  MAX_AUTHOR_DEVICE_ID_BYTES,
  MAX_AUTHOR_NAME_BYTES,
  MAX_NAME_BYTES,
  MAX_REVISION_AUTHORS,
  REVISION_AUTHOR_KINDS,
  checkBlobName,
  checkGroupPath,
  checkRetention,
  checkRevisionAuthors,
  checkRevisionId,
  checkText,
  checkFolderVaultFileName,
  checkVaultFileDir,
  checkVaultFileName,
  isReservedFileStem,
  isSkillFileName,
  groupKey,
  nameKey,
  nameProblem,
  normalizeId,
  revisionAuthorsProblem,
  textFacts,
  utf8Length,
  VAULT_FILE_DIRS,
  VAULT_FILE_NAMES,
  type TextFacts,
} from "./validate";
