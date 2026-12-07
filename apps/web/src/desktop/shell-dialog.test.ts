import { beforeEach, describe, expect, it } from "vitest";
import type { ShellQuestion } from "@postapad/core";
import { fakeDesktop } from "./fake-api";
import {
  answerShellDialog,
  currentShellQuestion,
  listenForShellDialogs,
  resetShellDialogsForTests,
} from "./shell-dialog";

const q = (id: number, extra: Partial<ShellQuestion> = {}): ShellQuestion => ({
  id,
  type: "warning",
  message: `Question ${String(id)}`,
  detail: "C:\notes\n\n• a warning",
  buttons: ["Use this folder anyway", "Cancel"],
  defaultId: 1,
  cancelId: 1,
  ...extra,
});

beforeEach(() => {
  resetShellDialogsForTests();
});

describe("shell dialogs", () => {
  it("does nothing on a shell without the dialogs group (it keeps its OS dialogs)", () => {
    const f = fakeDesktop({ dialogs: false });
    expect(listenForShellDialogs(f.api)).toBe(false);
    expect(f.dialogReady).toBe(0);
  });

  it("listens once, shows questions oldest first and sends each answer", () => {
    const f = fakeDesktop();
    expect(listenForShellDialogs(f.api)).toBe(true);
    expect(listenForShellDialogs(f.api)).toBe(true);
    expect(f.dialogReady).toBe(1);
    f.ask(q(1));
    f.ask(q(2));
    expect(currentShellQuestion()?.id).toBe(1);
    answerShellDialog(1, 0);
    expect(currentShellQuestion()?.id).toBe(2);
    answerShellDialog(2, 1);
    expect(currentShellQuestion()).toBeNull();
    expect(f.answers).toEqual(["1:0", "2:1"]);
  });

  it("answers a question only once", () => {
    const f = fakeDesktop();
    listenForShellDialogs(f.api);
    f.ask(q(1));
    answerShellDialog(1, 1);
    answerShellDialog(1, 0);
    expect(f.answers).toEqual(["1:1"]);
  });

  it("drops malformed questions and falls back to the safe default button", () => {
    const f = fakeDesktop();
    listenForShellDialogs(f.api);
    f.ask(q(1, { buttons: [] }));
    f.ask(q(2, { cancelId: 5 }));
    f.ask(q(3, { id: 1.5 }));
    expect(currentShellQuestion()).toBeNull();
    // Dropped ones are answered with their safe button where they have a usable one.
    expect(f.answers).toEqual(["1:1", "2:5"]);
    f.ask(q(4, { defaultId: 9, type: "bogus" as ShellQuestion["type"] }));
    expect(currentShellQuestion()).toMatchObject({ id: 4, defaultId: 1, type: "question" });
  });
});
