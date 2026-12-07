// "Run without exploring" reruns on the failed job's note, not on whichever note is open now.
import { beforeEach, describe, expect, it, vi } from "vitest";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";

const m = vi.hoisted(() => ({
  startAiJob: vi.fn((...a: unknown[]) => Promise.resolve(a.length > 0 ? "job" : "job")),
  showToast: vi.fn(),
  readNote: vi.fn(),
  boundId: "",
}));

vi.mock("../panel/start", () => ({ startAiJob: m.startAiJob, resolveTarget: () => null }));
vi.mock("../panel/state", () => ({ setAiPanelVisible: () => undefined }));
vi.mock("../../shell/toast", () => ({ showToast: m.showToast }));
vi.mock("../../editor/commands", () => ({
  getActiveEditor: () => ({ isReadOnly: () => false, getValue: () => "open note text" }),
}));
vi.mock("../../editor/binding", () => ({ getBindingStatus: () => ({ id: m.boundId }) }));
vi.mock("../gate", () => ({ aiSettings: () => ({ explore: false, providers: [] }) }));
vi.mock("./store", () => ({
  getSkillRegistry: () => ({ getSkill: () => ({ skill: { prompt: "p", explore: false } }) }),
}));
vi.mock("../../labels/store", () => ({ getLabelDefs: () => [] }));
vi.mock("../../notes/store", () => ({
  allEntries: () => [],
  getEntry: () => undefined,
  readNote: m.readNote,
}));

import { runFindLinks } from "./run";

beforeEach(() => {
  m.startAiJob.mockClear();
  m.showToast.mockClear();
  m.readNote.mockReset();
  m.boundId = B;
});

describe("runFindLinks with a note id", () => {
  it("uses the given note, not the open one", async () => {
    m.readNote.mockResolvedValue({ id: A, text: "stored text of A", trashedAt: null });
    await runFindLinks({ explore: false, noteId: A });
    expect(m.startAiJob).toHaveBeenCalledTimes(1);
    const arg = m.startAiJob.mock.calls[0]![0] as { context: { noteId: string; text: string } };
    expect(arg.context.noteId).toBe(A);
    expect(arg.context.text).toContain("stored text of A");
    expect(arg.context.text).not.toContain("open note text");
  });

  it("shows the not-found message when that note is gone or trashed", async () => {
    m.readNote.mockResolvedValue(null);
    await runFindLinks({ explore: false, noteId: A });
    m.readNote.mockResolvedValue({ id: A, text: "x", trashedAt: 5 });
    await runFindLinks({ explore: false, noteId: A });
    expect(m.startAiJob).not.toHaveBeenCalled();
    expect(m.showToast).toHaveBeenCalledTimes(2);
    expect(m.showToast).toHaveBeenCalledWith("This note no longer exists.");
  });

  it("without a note id still uses the open note", async () => {
    await runFindLinks({ explore: false });
    const arg = m.startAiJob.mock.calls[0]![0] as { context: { noteId: string } };
    expect(arg.context.noteId).toBe(B);
  });
});
