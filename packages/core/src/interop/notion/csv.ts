// Hand-written RFC 4180 reader for Notion database exports (docs/IMPORT-EXPORT.md, Notion databases).
// Pure: no DOM, no Node.

/**
 * Splits CSV text into records of fields. Fields are separated by `,`; records end at CRLF, LF or a
 * lone CR; a field starting with `"` runs to the closing `"` (`""` is a quote) and may hold commas
 * and line breaks. A leading BOM is dropped. The final line break does not start a record, and a
 * blank line (one empty field) is skipped. A stray quote inside an unquoted field is kept as is, and
 * an unterminated quoted field runs to the end of the text. Never throws.
 */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let i = 0;
  const n = text.length;
  const endRecord = (): void => {
    record.push(field);
    field = "";
    if (!(record.length === 1 && record[0] === "")) records.push(record);
    record = [];
  };
  while (i < n) {
    const c = text[i];
    if (c === '"' && field === "") {
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q === -1) {
          field += text.slice(i);
          i = n;
          break;
        }
        field += text.slice(i, q);
        if (text[q + 1] === '"') {
          field += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
      // Text after the closing quote up to the next separator is kept as part of the field.
      while (i < n && text[i] !== "," && text[i] !== "\n" && text[i] !== "\r")
        field += text.charAt(i++);
    } else if (c === ",") {
      record.push(field);
      field = "";
      i++;
    } else if (c === "\n" || c === "\r") {
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      endRecord();
    } else {
      field += c ?? "";
      i++;
    }
  }
  if (field !== "" || record.length > 0) endRecord();
  return records;
}
