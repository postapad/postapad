import { describe, expect, it } from "vitest";
import { LineOverflowError, LineSplitter } from "./lines";

describe("line splitter", () => {
  it("joins lines across chunks, also inside a multi-byte character", () => {
    const s = new LineSplitter(100);
    const bytes = Buffer.from('{"a":"한"}\n{"b":1}\r\n\n', "utf8");
    expect(s.push(bytes.subarray(0, 8))).toEqual([]);
    expect(s.push(bytes.subarray(8))).toEqual(['{"a":"한"}', '{"b":1}']);
  });
  it("rejects a line over the cap, with or without its newline", () => {
    expect(() => new LineSplitter(8).push(Buffer.from("123456789\n"))).toThrow(LineOverflowError);
    const s = new LineSplitter(8);
    s.push(Buffer.from("1234"));
    expect(() => s.push(Buffer.from("56789"))).toThrow(LineOverflowError);
    expect(new LineSplitter(8).push(Buffer.from("1234567\n"))).toEqual(["1234567"]);
  });
});
