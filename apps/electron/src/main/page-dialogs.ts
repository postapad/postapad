// Main's notices as in-app modals. A page that listens (`dialogs.onAsk`) gets them over IPC and answers with the
// index of the button pressed; a window whose page does not listen (the start-up screen, an older web layer) gets
// `null` here and main shows the OS dialog instead. No Electron import: main passes `send`.
//
// Only notices go to a page, never a question whose answer grants something: the renderer is untrusted and could
// answer it itself. The type still allows several buttons so a notice can offer harmless choices.
import type { ShellQuestion } from "@postapad/core";

/** A question without its id (the id is given here). */
export type Question = Omit<ShellQuestion, "id">;

export interface PageDialogs {
  /** The page of this window listens from now on; a notice its previous page did not answer is sent again. */
  ready(windowId: number): void;
  /** Whether this window's page listens. */
  isReady(windowId: number): boolean;
  /**
   * The page of the window navigated, reloaded or crashed (`closed` false), or the window closed. The page no
   * longer listens. A one-button notice waits for the next page of the window (a vault switch reloads every
   * window right after its error was sent); every other question, and everything when the window closed, is
   * answered with its `cancelId` (the safe answer).
   */
  gone(windowId: number, closed: boolean): void;
  /** An answer from a page. False (and nothing changes) when no such question is open in that window. */
  answer(windowId: number, id: number, index: number): boolean;
  /** Asks in the page of `windowId`: the button index pressed, or `null` when that page does not listen. */
  ask(windowId: number, q: Question): Promise<number> | null;
}

interface Open {
  windowId: number;
  q: ShellQuestion;
  /** Sent to a page that went away before answering: send again when the next page listens. */
  resend: boolean;
  resolve(index: number): void;
}

export function createPageDialogs(send: (windowId: number, q: ShellQuestion) => void): PageDialogs {
  const listening = new Set<number>();
  const open = new Map<number, Open>();
  let next = 1;
  return {
    ready: (windowId) => {
      listening.add(windowId);
      for (const o of open.values()) {
        if (o.windowId !== windowId || !o.resend) continue;
        o.resend = false;
        send(windowId, o.q);
      }
    },
    isReady: (windowId) => listening.has(windowId),
    gone: (windowId, closed) => {
      listening.delete(windowId);
      for (const [id, o] of [...open]) {
        if (o.windowId !== windowId) continue;
        if (!closed && o.q.buttons.length === 1) {
          o.resend = true;
          continue;
        }
        open.delete(id);
        o.resolve(o.q.cancelId);
      }
    },
    answer: (windowId, id, index) => {
      const o = open.get(id);
      if (o?.windowId !== windowId || o.resend) return false;
      if (!Number.isInteger(index) || index < 0 || index >= o.q.buttons.length) return false;
      open.delete(id);
      o.resolve(index);
      return true;
    },
    ask: (windowId, q) => {
      if (!listening.has(windowId)) return null;
      const id = next++;
      const full: ShellQuestion = { id, ...q, buttons: [...q.buttons] };
      return new Promise<number>((resolve) => {
        open.set(id, { windowId, q: full, resend: false, resolve });
        send(windowId, full);
      });
    },
  };
}
