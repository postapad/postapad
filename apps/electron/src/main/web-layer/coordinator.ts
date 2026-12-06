// Reload coordination for a layer switch (apply or rollback): every app window flushes its pending saves before any
// window reloads. Event-driven only (I-27): a window counts as done when it answers `prepared(token)`, closes, its
// renderer goes away, or its page navigates; there is no timer. The user may end the wait ("Reload anyway") when a
// window is stuck; its unsaved text also sits in the page's synchronous pending copy.
import { randomBytes } from "node:crypto";

export interface CoordinatedWindow {
  /** webContents id. */
  readonly id: number;
  /** Pushes `pp:web:prepare {token}` to the page. */
  prepare(token: string): void;
}

export interface ReloadCoordinatorDeps {
  /**
   * App windows at the moment a round starts (windows on the `data:` start-up screen are not app windows: they load
   * the app later from the new pointer).
   */
  appWindows(): readonly CoordinatedWindow[];
  /** 16 lowercase hex; random by default. */
  newToken?: () => string;
  log?: { info(event: string, fields?: Record<string, string | number | boolean | null>): void };
}

export interface ReloadCoordinator {
  /** Asks every booted app window to flush; resolves once each is done. `onWaiting` reports the windows left. */
  flush(onWaiting?: (waiting: number) => void): Promise<void>;
  /** The page of `windowId` flushed for `token`. A stale or unknown token is ignored. */
  prepared(windowId: number, token: string): void;
  /** The page of `windowId` reported `booted`: it has flushers from now on and is waited for. */
  booted(windowId: number): void;
  /** The page of `windowId` is gone: closed, renderer gone, or a new document started. */
  gone(windowId: number): void;
  /** The user ends the wait: the round completes now. */
  applyAnyway(): void;
  /** Windows the current round still waits for (0 when no round runs). */
  waiting(): number;
}

export const TOKEN_RE = /^[0-9a-f]{16}$/;

interface Round {
  readonly token: string;
  readonly left: Set<number>;
  readonly onWaiting: (waiting: number) => void;
  readonly done: () => void;
}

export function createReloadCoordinator(deps: ReloadCoordinatorDeps): ReloadCoordinator {
  const newToken = deps.newToken ?? (() => randomBytes(8).toString("hex"));
  // Pages that rendered their shell since their last navigation. A page that has not booted registered no flushers
  // and shows no editor, so it has nothing to save: it is not waited for (a broken page must not block a rollback).
  const bootedWindows = new Set<number>();
  let round: Round | null = null;

  const settle = (r: Round): void => {
    if (round !== r) return;
    if (r.left.size > 0) {
      r.onWaiting(r.left.size);
      return;
    }
    round = null;
    r.done();
  };
  const finish = (windowId: number): void => {
    const r = round;
    if (!r || !r.left.delete(windowId)) return;
    settle(r);
  };

  return {
    flush(onWaiting = () => undefined) {
      // One round at a time (the updater queue serialises apply and rollback); a new round ends an older one.
      const old = round;
      if (old) {
        round = null;
        old.done();
      }
      return new Promise<void>((resolve) => {
        const token = newToken();
        const windows = deps.appWindows().filter((w) => bootedWindows.has(w.id));
        const r: Round = {
          token,
          left: new Set(windows.map((w) => w.id)),
          onWaiting,
          done: resolve,
        };
        round = r;
        deps.log?.info("web-layer-prepare", { windows: r.left.size });
        for (const w of windows) w.prepare(token);
        settle(r);
      });
    },
    prepared(windowId, token) {
      if (round?.token !== token) return;
      finish(windowId);
    },
    booted(windowId) {
      bootedWindows.add(windowId);
    },
    gone(windowId) {
      bootedWindows.delete(windowId);
      finish(windowId);
    },
    applyAnyway() {
      const r = round;
      if (!r) return;
      deps.log?.info("web-layer-reload-anyway", { waiting: r.left.size });
      r.left.clear();
      settle(r);
    },
    waiting: () => round?.left.size ?? 0,
  };
}
