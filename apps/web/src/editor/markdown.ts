// The one Markdown parser of the editor: CommonMark + GitHub Flavored Markdown (tables, task lists,
// strikethrough, autolinks), as the note format specifies. DOM-free.
// Tables and strikethrough use the format's own rules (markdown-table.ts, markdown-strike.ts) instead of the stock
// GFM extensions.
import { Autolink, TaskList, parser } from "@lezer/markdown";
import { GfmTable } from "./markdown-table";
import { GfmStrikethrough } from "./markdown-strike";
import { CjkEmphasis } from "./markdown-emphasis";
import { MathSyntax } from "./markdown-math";

export const markdownParser = parser.configure([
  GfmTable,
  TaskList,
  GfmStrikethrough,
  Autolink,
  CjkEmphasis,
  MathSyntax,
]);
