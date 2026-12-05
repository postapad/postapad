// TypeScript twin of `postapad debug parse|edit --json`: prints the same canonical JSON.
//   node scripts/debug-parse.mjs [--label NAME]... <file|->     parse report of a note file
//   node scripts/debug-parse.mjs --edit                         edit request JSON on stdin
import { readFileSync } from "node:fs";
import { canonical, editReport, parseReport } from "./lib/debug-json.mjs";

const args = process.argv.slice(2);
const labels = [];
let file;
let edit = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--label") labels.push(args[++i]);
  else if (args[i] === "--edit") edit = true;
  else if (args[i] === "--json") continue;
  else file = args[i];
}

if (edit) {
  const req = JSON.parse(readFileSync(0, "utf8"));
  console.log(canonical(await editReport(req)));
} else if (file !== undefined) {
  // Buffer#toString keeps a BOM, as the Rust side does.
  const text = readFileSync(file === "-" ? 0 : file).toString("utf8");
  console.log(canonical(await parseReport(text, labels)));
} else {
  console.error("usage: node scripts/debug-parse.mjs [--label NAME]... <file|-> | --edit");
  process.exit(2);
}
