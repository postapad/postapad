// The note window (`?view=note&note=<id>`): one note in its own window, with the full editor. It has no menubar, so
// every state it can be in (waiting, connecting, missing, error, editing) carries the same title bar, which is a drag
// region for the installed app, with the controls marked no-drag.
//
// Ownership: the window edits the note only while it holds the Web Lock `postapad:note-<id>`. The main window learns of
// the window from a message, writes what its own editor still holds for the note, and answers; only then does this
// window read the note and allow edits, so two editors never hold different texts of one note.
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { allowNoteWindowWrites } from "../notes/session";
import { getEntry, openNote, selectedId, subscribeNotes } from "../notes/store";
import { EditorPane } from "../editor/EditorPane";
import { saveNow } from "../editor/save-now";
import { NotePicker } from "../editor/links/NotePicker";
import { PrintDialog } from "../print/PrintDialog";
import { setPrintOpen } from "../print/state";
import { ToastHost } from "../shell/toast";
import { onWindowsMessage, postWindows } from "./channel";
import { raiseThisWindow } from "./raise";
import { answerSaveAll } from "./save-all";
import { forgetWindow, saveWindowBounds } from "./registry";
import { editLocks } from "./edit-lock-page";
import type { Claim, TakeoverFailure } from "./edit-lock";
import { takeoverMessage } from "../editor/EditorBanners";
import { getPlatform } from "../platform";
import { getSettings } from "../settings/store";
import { keepOnTopSupported, openKeepOnTop } from "./pip";
import { noteWindowName, noteWindowUrl, type NoteWindowTarget, type WindowBounds } from "./route";
import { windowTitle } from "../profiles/view";
import "./windows.css";

type Phase = "waiting" | "syncing" | "ready" | "missing" | "pip" | "blocked";

const ownId = crypto.randomUUID();

const boundsNow = (): WindowBounds => ({
  x: window.screenX,
  y: window.screenY,
  w: window.outerWidth,
  h: window.outerHeight,
});

export function NoteWindow({ target }: { target: NoteWindowTarget }) {
  useLang();
  const { noteId } = target;
  const [phase, setPhase] = useState<Phase>("waiting");
  const [, bump] = useState(0);
  // The editor is locked while the note is handed to the always-on-top window.
  const [leaving, setLeaving] = useState(false);
  const lock = useRef<Claim | null>(null);
  const [blockedBy, setBlockedBy] = useState<TakeoverFailure | null>(null);
  const closeRef = useRef<(remote?: boolean) => Promise<void>>(() => Promise.resolve());
  const pipSize = useRef({ w: 420, h: 520 });
  // In the desktop app "Keep on top" is the window itself staying above the others: no second window, no hand-over.
  const desktopWindow = getPlatform().desktop?.window ?? null;
  const [onTop, setOnTop] = useState(false);
  // A reloaded window can already be pinned: show the real state.
  useEffect(() => {
    if (!desktopWindow) return;
    let live = true;
    void desktopWindow.isAlwaysOnTop().then(
      (on) => {
        if (live) setOnTop(on);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [desktopWindow]);
  const toggleOnTop = () => {
    if (!desktopWindow) return;
    void desktopWindow.setAlwaysOnTop(!onTop).then(setOnTop, (err: unknown) => {
      console.warn("could not change the always-on-top state", err);
    });
  };
  // Which time the window takes its lock: bumped to take it again after Picture-in-Picture ends.
  const [round, setRound] = useState(0);

  // Take the note, agree with the main window, then read the note.
  useEffect(() => {
    const run = { cancelled: false };
    const stopped = (): boolean => run.cancelled;
    const l = editLocks().claim(noteId);
    lock.current = l;
    setPhase("waiting");
    setBlockedBy(null);
    void (async () => {
      await l.ready;
      if (stopped()) return;
      // With "edit one note in several windows" on, this window joins the one that edits the note instead.
      if (l.state() !== "held" && !getSettings().windowsShareNotes) {
        // Another window edits this note: it hands it over (what it holds is written first).
        setPhase("syncing");
        const res = await editLocks().takeOver(noteId);
        if (stopped()) return;
        if (!res.ok) {
          setBlockedBy(res.reason);
          setPhase("blocked");
          return;
        }
      }
      postWindows({ type: "open", noteId, from: ownId });
      allowNoteWindowWrites();
      const rec = await openNote(noteId);
      if (stopped()) return;
      setPhase(rec ? "ready" : "missing");
    })().catch((err: unknown) => {
      console.warn("could not open the note window", err);
      if (!run.cancelled) setPhase("missing");
    });
    return () => {
      run.cancelled = true;
      l.release();
    };
  }, [noteId, round]);

  // Messages from the main window and from other note windows.
  useEffect(
    () =>
      onWindowsMessage((m) => {
        if (m.type === "close") void closeRef.current(true);
        else if (m.type === "save-all") answerSaveAll(m.token, noteId);
        else if (m.type === "focus" && m.noteId === noteId) raiseThisWindow();
        else if (m.type === "gather") {
          const b = m.slots[noteId];
          if (!b) return;
          try {
            window.resizeTo(b.w, b.h);
            window.moveTo(b.x, b.y);
          } catch {
            // a window the browser does not let a script move
          }
          saveWindowBounds(noteId, b);
        }
      }),
    [noteId],
  );

  // This window shows only its note: a link to another note is shown in the main window.
  useEffect(
    () =>
      subscribeNotes(() => {
        bump((n) => n + 1);
        if (phase !== "ready") return;
        const sel = selectedId();
        if (sel !== null && sel !== noteId) {
          postWindows({ type: "show", noteId: sel });
          void openNote(noteId);
        }
      }),
    [noteId, phase],
  );

  // The window's place is remembered whenever it can have changed (a window has no move event; it is read on every
  // event that follows a move or resize, and when the window goes away).
  useEffect(() => {
    if (target.pip || phase !== "ready") return;
    // A window the main window reused for another note has been renamed: it is no longer this note's place.
    const save = () => {
      if (window.name === "" || window.name === noteWindowName(noteId))
        saveWindowBounds(noteId, boundsNow());
    };
    save();
    const events: [EventTarget, string][] = [
      [window, "resize"],
      [window, "blur"],
      [window, "focus"],
      [window, "pagehide"],
      [document, "visibilitychange"],
      [document.documentElement, "pointerenter"],
      [document.documentElement, "pointerleave"],
    ];
    events.forEach(([el, ev]) => el.addEventListener(ev, save));
    return () => events.forEach(([el, ev]) => el.removeEventListener(ev, save));
  }, [noteId, phase, target.pip]);

  const entry = getEntry(noteId);
  const title = entry && !entry.untitled ? entry.title : t("window.untitled", "Untitled note");
  useEffect(() => {
    document.title = windowTitle(title);
  }, [title]);

  // `remote`: closed by the main window (a profile switch); the position stays remembered for "reopen".
  const close = async (remote = false) => {
    await saveNow().catch(() => undefined);
    if (!target.pip && !remote) forgetWindow(noteId);
    // A closed window is not asked about again; this also ends a Picture-in-Picture frame (its own window).
    if (target.pip) window.parent.close();
    else window.close();
  };
  closeRef.current = close;

  // Hand the note to the always-on-top window, in this order: ask for that window (only a click may), lock this editor,
  // write everything it holds, and only then give the note's lock up (the phase change below).
  const keepOnTop = async () => {
    const src = noteWindowUrl(
      new URL(import.meta.env.BASE_URL, window.location.origin).toString(),
      {
        noteId,
        handOver: true,
        pip: true,
      },
    );
    pipSize.current = { w: Math.min(window.innerWidth, 560), h: Math.min(window.innerHeight, 640) };
    const opening = openKeepOnTop(src, pipSize.current, () => setRound((n) => n + 1)); // starts inside the click
    setLeaving(true);
    try {
      await saveNow();
      if (await opening) setPhase("pip"); // the effect below releases the lock; the other window then takes the note
    } catch (err) {
      console.warn("could not open the always-on-top window", err);
    } finally {
      setLeaving(false);
    }
  };
  useEffect(() => {
    if (phase === "pip") lock.current?.release();
  }, [phase]);

  useEffect(() => {
    if (phase === "missing" && !target.pip) forgetWindow(noteId); // a note that is gone is not offered again
  }, [phase, noteId, target.pip]);

  // The opener window sees the close and takes the note back; what this editor holds is written first.
  const backToWindow = async () => {
    await saveNow().catch(() => undefined);
    window.parent.close();
  };

  const status =
    phase === "waiting"
      ? t("window.waiting", "Opening the note…")
      : phase === "blocked"
        ? takeoverMessage(blockedBy ?? "unavailable")
        : phase === "syncing"
          ? t("window.connecting", "Taking over editing from the other window…")
          : phase === "missing"
            ? t("window.missing", "This note no longer exists.")
            : phase === "pip"
              ? t("window.onTop", "This note is shown in the always-on-top window.")
              : null;

  return (
    <div class="note-window" data-testid="note-window" data-state={phase}>
      <header class="win-bar" data-testid="win-bar">
        <h1 class="win-title" data-testid="win-title">
          {title}
        </h1>
        <div class="win-actions">
          {target.pip ? (
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              data-testid="win-back"
              onClick={() => void backToWindow()}
            >
              {t("window.backToWindow", "Back to window")}
            </button>
          ) : (
            <>
              {desktopWindow !== null && phase === "ready" && (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  data-testid="win-keep-on-top"
                  aria-pressed={onTop}
                  title={t("window.keepOnTop.hintDesktop", "Keep this window above other windows")}
                  onClick={toggleOnTop}
                >
                  {t("window.keepOnTop", "Keep on top")}
                </button>
              )}
              {desktopWindow === null && keepOnTopSupported() && phase === "ready" && (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  data-testid="win-keep-on-top"
                  title={t(
                    "window.keepOnTop.hint",
                    "Show this note in a small window that stays above other windows",
                  )}
                  onClick={() => void keepOnTop()}
                >
                  {t("window.keepOnTop", "Keep on top")}
                </button>
              )}
              {phase === "ready" && (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  data-testid="win-print"
                  title={t("cmd.file.print", "Print…")}
                  onClick={() => setPrintOpen(true)}
                >
                  {t("cmd.file.print", "Print…")}
                </button>
              )}
              {phase === "ready" && (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  data-testid="win-show-main"
                  onClick={() => postWindows({ type: "show", noteId })}
                >
                  {t("window.showInMain", "Show in main window")}
                </button>
              )}
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                data-testid="win-close"
                onClick={() => void close()}
              >
                {t("window.close", "Close window")}
              </button>
            </>
          )}
        </div>
      </header>
      {status !== null && (
        <p class="win-status" role="status" data-testid="win-status">
          {status}{" "}
          {phase === "blocked" && (
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              data-testid="win-retry"
              onClick={() => setRound((n) => n + 1)}
            >
              {t("editor.takeOver.retry", "Retry")}
            </button>
          )}
        </p>
      )}
      {phase === "ready" && (
        <main class="win-editor" inert={leaving}>
          <EditorPane />
        </main>
      )}
      <NotePicker />
      <PrintDialog />
      <ToastHost />
    </div>
  );
}
