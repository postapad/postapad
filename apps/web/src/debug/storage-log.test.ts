import { beforeEach, describe, expect, it } from "vitest";
import type { StorageBackend } from "@postapad/core";
import { clearLog, getEntries, resetLogForTests, setLogLevel } from "./log";
import { logStorage } from "./storage-log";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

const fake = {
  create: (text: string) => Promise.resolve({ id: ID, text }),
  read: (id: string) => Promise.resolve({ id }),
  move: (id: string, group: string) => Promise.resolve({ id, group }),
} as unknown as StorageBackend;

beforeEach(() => {
  resetLogForTests();
  setLogLevel("trace");
  clearLog();
});

describe("logStorage", () => {
  it("never logs a note body or a group name, even a short one", async () => {
    const b = logStorage(fake);
    await b.create("hi");
    await b.create("a secret diary entry");
    await (b as unknown as { move(id: string, g: string): Promise<unknown> }).move(
      ID,
      "Private Folder",
    );
    const text = JSON.stringify(getEntries());
    expect(text).not.toContain('hi"');
    expect(text).not.toContain("secret");
    expect(text).not.toContain("Private Folder");
    expect(text).toContain("string:2");
    expect(text).toContain(ID);
  });
});
