// The desktop shell's messages and questions as an in-app modal instead of the OS dialog box. Text only; the
// shell chose the words (and their language). Escape gives the shell's safe answer.
import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { DesktopApi } from "../platform";
import { answerShellDialog, listenForShellDialogs, useShellQuestion } from "./shell-dialog";
import "./desktop.css";

export function ShellDialog() {
  const q = useShellQuestion();
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<HTMLButtonElement>(null);
  const open = q !== null;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
    // Each question starts on its default button, so Enter presses it.
    if (open) focusRef.current?.focus();
  }, [open, q?.id]);
  // The safe answer on the left, the others after it, as in the app's own dialogs.
  const order =
    q === null ? [] : [q.cancelId, ...q.buttons.map((_, i) => i).filter((i) => i !== q.cancelId)];
  return (
    <dialog
      ref={ref}
      class="dialog shell-dialog"
      data-testid="shell-dialog"
      // A click outside does not answer: only a button or Escape (the safe answer) does.
      data-backdrop="keep"
      data-type={q?.type}
      role={q?.type === "error" || q?.type === "warning" ? "alertdialog" : undefined}
      aria-labelledby="shell-dialog-message"
      aria-describedby="shell-dialog-detail"
      onCancel={(e) => {
        e.preventDefault();
        if (q) answerShellDialog(q.id, q.cancelId);
      }}
    >
      {q && (
        <div class="dialog-body" key={q.id}>
          <h2 id="shell-dialog-message" data-testid="shell-dialog-message">
            {q.message}
          </h2>
          <div
            id="shell-dialog-detail"
            class="shell-dialog-detail"
            data-testid="shell-dialog-detail"
          >
            {q.detail
              .split(/\n{2,}/)
              .filter((p) => p.trim() !== "")
              .map((p, i) => (
                <p key={i}>{p}</p>
              ))}
          </div>
          <div class="dialog-actions">
            {order.map((i) => (
              <button
                key={i}
                type="button"
                ref={i === q.defaultId ? focusRef : undefined}
                class={i === q.defaultId ? "btn btn--primary" : "btn"}
                data-testid={`shell-dialog-button-${String(i)}`}
                onClick={() => {
                  answerShellDialog(q.id, i);
                }}
              >
                {q.buttons[i]}
              </button>
            ))}
          </div>
        </div>
      )}
    </dialog>
  );
}

/**
 * Listens for the shell's messages and mounts the modal, once per page and in every kind of window (the vault
 * screen too). Without a `dialogs` group (an older shell) nothing happens and the shell keeps its OS dialogs.
 */
export function mountShellDialogs(api: DesktopApi): void {
  if (document.getElementById("desktop-shell-dialog")) return;
  if (!listenForShellDialogs(api)) return;
  const el = document.createElement("div");
  el.id = "desktop-shell-dialog";
  document.body.appendChild(el);
  render(<ShellDialog />, el);
}
