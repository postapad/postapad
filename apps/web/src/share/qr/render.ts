// Draws one QR symbol on a canvas with qrcode-generator. Only canvas fillRect is used: no markup is built from
// the text, so scanned or typed text can never become HTML. Frame texts are Base45, so alphanumeric mode applies.
import qrcode from "qrcode-generator";

const QUIET_MODULES = 4;

/** Draws `text` (ECC M, alphanumeric mode) and sizes the canvas to a whole number of pixels per module. Returns the module count. */
export function drawQr(canvas: HTMLCanvasElement, text: string, targetPx = 640): number {
  const qr = qrcode(0, "M");
  qr.addData(text, "Alphanumeric");
  qr.make();
  const n = qr.getModuleCount();
  const total = n + QUIET_MODULES * 2;
  const cell = Math.max(3, Math.floor(targetPx / total));
  const size = total * cell;
  if (canvas.width !== size) canvas.width = size;
  if (canvas.height !== size) canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d canvas");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000";
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++)
      if (qr.isDark(r, c))
        ctx.fillRect((c + QUIET_MODULES) * cell, (r + QUIET_MODULES) * cell, cell, cell);
  return n;
}
