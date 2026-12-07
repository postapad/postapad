// Storage contract and the in-memory backend. The conformance suite is a separate
// entry point (`@postapad/core/storage/conformance`) so apps do not bundle it.
export type * from "./types";
export * from "./topic-index";
export * from "./topic-suggest";
export * from "./groups";
export * from "./errors";
export * from "./memory";
export {
  MAX_NAME_BYTES,
  checkBlobName,
  checkGroupPath,
  checkRetention,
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
  textFacts,
  utf8Length,
  VAULT_FILE_DIRS,
  VAULT_FILE_NAMES,
  type TextFacts,
} from "./validate";
