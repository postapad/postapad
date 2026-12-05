// A click on the dimmed area outside a modal <dialog> dismisses it like Esc, so every dialog gets the same rule
// without wiring each one. Per dialog, `data-backdrop` picks the behaviour:
//   (absent)  close, through the same `cancel` path as Esc
//   "guard"   close only while nothing has been typed or changed in it (a form with unsaved input stays open)
//   "keep"    never close on an outside click (a decision that has to be made)
// Only a press that starts AND ends on the backdrop counts, so a drag that began inside the dialog (text selection)
// never closes it.

import { maybe } from "../optional-env";

const outside = (dlg: HTMLDialogElement, x: number, y: number): boolean => {
  const r = dlg.getBoundingClientRect();
  return x < r.left || x > r.right || y < r.top || y > r.bottom;
};

/** Close `dlg` the way Esc does: its own `cancel` handler runs (and may veto the native close). */
function dismiss(dlg: HTMLDialogElement): void {
  const ev = new Event("cancel", { cancelable: true });
  dlg.dispatchEvent(ev);
  if (!ev.defaultPrevented && dlg.open) dlg.close();
}

export function installBackdropClose(doc: Document = document): () => void {
  let pressed: HTMLDialogElement | null = null;

  const onDown = (ev: Event) => {
    const e = ev as PointerEvent;
    const t = e.target;
    pressed =
      e.button === 0 && t instanceof HTMLDialogElement && t.open && outside(t, e.clientX, e.clientY)
        ? t
        : null;
  };
  const onClick = (ev: Event) => {
    const e = ev as MouseEvent;
    const dlg = pressed;
    pressed = null;
    if (!dlg || e.target !== dlg || !dlg.open || !outside(dlg, e.clientX, e.clientY)) return;
    const mode = dlg.dataset.backdrop;
    if (mode === "keep") return;
    if (mode === "guard" && dlg.dataset.touched) return;
    dismiss(dlg);
  };
  // Typing or changing anything inside a dialog marks it, until it closes.
  const onEdit = (ev: Event) => {
    const dlg = maybe(ev.target as Element | null)?.closest?.("dialog");
    if (dlg) dlg.dataset.touched = "1";
  };
  const onClose = (ev: Event) => {
    if (ev.target instanceof HTMLDialogElement) delete ev.target.dataset.touched;
  };

  doc.addEventListener("pointerdown", onDown, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("input", onEdit, true);
  doc.addEventListener("change", onEdit, true);
  doc.addEventListener("close", onClose, true);
  return () => {
    doc.removeEventListener("pointerdown", onDown, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("input", onEdit, true);
    doc.removeEventListener("change", onEdit, true);
    doc.removeEventListener("close", onClose, true);
  };
}
