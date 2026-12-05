// "Save as…" for an attachment: the browser's save dialog where the page may ask for one, else a download. The saved
// file always gets the neutral type, so nothing here can be opened and run by the browser.
import { SAVE_TYPE } from "../attachments/kinds";

interface SavePickerWindow {
  showSaveFilePicker?: (o: { suggestedName: string }) => Promise<{
    createWritable(): Promise<{ write(d: Blob): Promise<void>; close(): Promise<void> }>;
  }>;
}

/** Saves `bytes` as `name`. Resolves false when the user cancelled the dialog. */
export async function saveAs(name: string, bytes: Uint8Array): Promise<boolean> {
  const blob = new Blob([bytes as BlobPart], { type: SAVE_TYPE });
  const picker = (window as unknown as SavePickerWindow).showSaveFilePicker;
  if (typeof picker === "function") {
    try {
      const handle = await picker.call(window, { suggestedName: name });
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return false;
      // The picker is not allowed here (no user activation left, embedded page): fall back to a download.
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
