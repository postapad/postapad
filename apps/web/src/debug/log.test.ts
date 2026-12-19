import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLog,
  entrySeq,
  followLevel,
  getEntries,
  log,
  onLevelChange,
  record,
  resetLogForTests,
  setLogLevel,
} from "./log";

beforeEach(() => {
  resetLogForTests(5);
  setLogLevel("info");
  clearLog();
});

describe("the logger", () => {
  it("keeps entries at the setting and above, drops the rest", () => {
    log.error("t", "e");
    log.info("t", "i");
    log.debug("t", "d");
    log.trace("t", "x");
    expect(getEntries().map((e) => e.msg)).toEqual(["e", "i"]);
  });
  it("records everything at trace", () => {
    setLogLevel("trace");
    clearLog();
    log.trace("t", "x");
    expect(getEntries().length).toBe(1);
  });
  it("redacts data before it is kept", () => {
    log.info("t", "m", { apiKey: "sk-1", text: "hello", file: "C:\\a\\b\\c.txt" });
    expect(getEntries()[0]!.data).toEqual({
      apiKey: "[redacted]",
      text: "[text:5]",
      file: "[file:.txt len=5]",
    });
  });
  it("keeps at most the buffer size, newest last", () => {
    for (let i = 0; i < 8; i++) record("info", "t", String(i));
    expect(getEntries().map((e) => e.msg)).toEqual(["3", "4", "5", "6", "7"]);
  });
  it("stamps time, level, category and window", () => {
    log.warn("cat", "msg");
    const e = getEntries()[0]!;
    expect(e).toMatchObject({ level: "warn", cat: "cat", msg: "msg" });
    expect(typeof e.t).toBe("number");
    expect(typeof e.w).toBe("string");
  });
});

describe("level changes and entry order", () => {
  it("tells listeners after the level is set here or followed from another window", () => {
    const seen: string[] = [];
    const off = onLevelChange((l) => seen.push(l));
    setLogLevel("debug");
    followLevel("trace");
    off();
    setLogLevel("info");
    expect(seen).toEqual(["debug", "trace"]);
  });
  it("numbers entries in the order they were added, never reusing a number", () => {
    log.info("t", "a");
    log.info("t", "b");
    const [a, b] = getEntries();
    expect(entrySeq(b!)).toBeGreaterThan(entrySeq(a!));
    clearLog();
    log.info("t", "c");
    expect(entrySeq(getEntries()[0]!)).toBeGreaterThan(entrySeq(b!));
  });
});
