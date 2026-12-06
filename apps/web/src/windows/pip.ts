// "Keep on top": Document Picture-in-Picture gives a small window the browser keeps above all others. Only Chromium
// has it; where it is missing the option is not offered (a desktop shell can offer a real always-on-top window later).
interface PipWindow extends Window {
  document: Document;
}
interface PipApi {
  requestWindow(options?: { width?: number; height?: number }): Promise<PipWindow>;
}

const api = (): PipApi | null => {
  const a = (window as unknown as { documentPictureInPicture?: PipApi }).documentPictureInPicture;
  return a && typeof a.requestWindow === "function" ? a : null;
};

export const keepOnTopSupported = (): boolean => api() !== null;

/**
 * Opens the always-on-top window showing `src` (a note window address in hand-over mode) in a full-size frame.
 * Must run straight from a click. `onClosed` runs once when the user closes the window.
 */
export async function openKeepOnTop(
  src: string,
  size: { w: number; h: number },
  onClosed: () => void,
): Promise<boolean> {
  const a = api();
  if (!a) return false;
  const pip = await a.requestWindow({ width: Math.round(size.w), height: Math.round(size.h) });
  const doc = pip.document;
  doc.body.style.margin = "0";
  doc.body.style.overflow = "hidden";
  const frame = doc.createElement("iframe");
  frame.src = src;
  frame.title = "Note";
  frame.style.cssText = "border:0;width:100vw;height:100vh;display:block";
  doc.body.append(frame);
  pip.addEventListener("pagehide", onClosed, { once: true });
  return true;
}
