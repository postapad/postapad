// "Save now": the open editor binding registers how to write its pending text immediately, so a command (File > Save)
// can flush the debounced save without knowing about the binding.
let saver: (() => Promise<void>) | null = null;

export function setSaveNow(fn: (() => Promise<void>) | null): void {
  saver = fn;
}

/** Writes pending text now. Resolves once it is stored (or kept pending after a failed write). */
export async function saveNow(): Promise<void> {
  await saver?.();
}
