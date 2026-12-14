// Postapad plugin API (docs/PLUGINS.md): manifest types and validator, permission model, RPC message
// schema, guarded item operations, versioning and safe-mode rules. Pure TypeScript: no DOM, Node or
// Electron APIs. The in-memory fake host for tests is exported from "@postapad/plugin-api/testing".

export * from "./version";
export * from "./permissions";
export * from "./manifest";
export * from "./data";
export * from "./append";
export * from "./rpc";
export * from "./endpoint";
export * from "./keys";
export * from "./safe-mode";
export {
  estimateSize,
  isJsonValue,
  isNoteDate,
  isNoteId,
  utf8Length,
  type JsonValue,
} from "./util";
