// Splits a byte stream into newline-terminated lines, with a cap on one line's length. Pure (no I/O).

export class LineOverflowError extends Error {
  constructor() {
    super("line-too-long");
  }
}

export class LineSplitter {
  private chunks: Buffer[] = [];
  private size = 0;

  /** `maxBytes` counts the line including its newline. */
  constructor(private readonly maxBytes: number) {}

  /** Returns the complete lines (without the newline, empty ones skipped). Throws when a line exceeds the cap. */
  push(chunk: Buffer): string[] {
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) break;
      const piece = chunk.subarray(start, nl);
      if (this.size + piece.length + 1 > this.maxBytes) throw new LineOverflowError();
      const whole = this.size === 0 ? piece : Buffer.concat([...this.chunks, piece]);
      this.chunks = [];
      this.size = 0;
      const text = whole.toString("utf8").replace(/\r$/, "");
      if (text !== "") lines.push(text);
      start = nl + 1;
    }
    const rest = chunk.subarray(start);
    if (rest.length > 0) {
      if (this.size + rest.length + 1 > this.maxBytes) throw new LineOverflowError();
      this.chunks.push(rest);
      this.size += rest.length;
    }
    return lines;
  }
}
