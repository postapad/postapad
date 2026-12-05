// The one Markdown parser of the editor: CommonMark + GitHub Flavored Markdown (tables, task lists,
// strikethrough, autolinks), as the note format specifies. DOM-free.
import { GFM, parser } from "@lezer/markdown";

export const markdownParser = parser.configure(GFM);
