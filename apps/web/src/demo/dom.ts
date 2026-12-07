// Waiting for the page to show something, without a timer: a MutationObserver wakes the check on every change.

/** Resolves with the first element matching `selector` (also when it is there already). */
export function waitForElement(selector: string): Promise<Element> {
  return new Promise((resolve) => {
    const find = (): boolean => {
      const el = document.querySelector(selector);
      if (el) resolve(el);
      return el !== null;
    };
    if (find()) return;
    const observer = new MutationObserver(() => {
      if (find()) observer.disconnect();
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
    });
  });
}
