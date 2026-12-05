// Vault-level files in `.postapad/` (FORMAT.md §5.4) and the span-keeping JSON reader they use.
export * from "./labels-file";
export { JsonSyntaxError, parseJsonWithSpans, type JsonNode } from "./json";
