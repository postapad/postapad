import { afterEach, describe, expect, it, vi } from "vitest";

const deliver = vi.fn((message: { body: string }) =>
  Promise.resolve(message).then(() => undefined),
);
vi.mock("./notify", () => ({ deliver }));
vi.mock("../notes/store", () => ({ getNotesState: () => ({ ready: true }) }));
vi.mock("../shell/toast", () => ({ showToast: vi.fn() }));
vi.mock("../i18n", () => ({ t: (_k: string, en: string) => en }));
vi.mock("../profiles/active", () => ({
  names: () => ({ remindersState: "state", remindersLock: "lock", remindersTag: "tag" }),
}));
vi.mock("../settings", () => ({
  getSettings: () => ({ reminders: true, reminderShowText: true }),
  subscribeSettings: () => () => undefined,
}));
// The index is already complete when this window becomes the leader, and it never changes afterwards.
vi.mock("../views/store", () => ({
  holdRollup: () => () => undefined,
  getRollup: () => ({ pending: false, notes: [{ id: "N1" }] }),
  subscribeRollup: () => () => undefined,
}));
vi.mock("../views/calendar/model", () => ({
  buildEntries: () => [
    {
      key: "k",
      noteId: "N1",
      noteTitle: "Plan",
      kind: "task",
      which: "due",
      time: "2026-12-07T10:00:00Z",
      day: "2026-12-07",
      line: 2,
      text: "Call Mina",
      status: "open",
      overdue: true,
      checkbox: 0,
    },
  ],
}));

afterEach(() => vi.unstubAllGlobals());

describe("reminders engine", () => {
  it("fires a due reminder on the first pass when the index is already complete at election", async () => {
    const store = new Map<string, string>([
      ["state", JSON.stringify({ checkedAt: Date.parse("2026-12-07T00:00:00Z"), notified: {} })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.useFakeTimers({ now: Date.parse("2026-12-08T00:00:00Z"), toFake: ["Date", "setTimeout"] });
    const { startReminders } = await import("./engine");
    startReminders();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]![0]).toMatchObject({ body: "Call Mina" });
    vi.useRealTimers();
  });
});
