import type { Locator } from "@playwright/test";

/**
 * Drags `source` onto `target` by dispatching the HTML drag-and-drop events in the page with one shared
 * DataTransfer. Playwright's WebKit cannot run the native drag sequence with custom drag data, so this is the
 * one way that works in both engines. The app's own handlers do everything else: `dragstart` fills the payload,
 * `dragover` accepts the drop, `drop` reads the payload. `at` is the drop point inside `target` (default: centre).
 */
export async function dragTo(
  source: Locator,
  target: Locator,
  at?: { x: number; y: number },
): Promise<void> {
  const targetHandle = await target.elementHandle();
  if (!targetHandle) throw new Error("drag target not found");
  await source.evaluate(
    (from, [to, point]) => {
      const rectOf = (el: Element) => el.getBoundingClientRect();
      const fire = (el: Element, type: string, dt: DataTransfer, r: DOMRect, p?: typeof point) => {
        const clientX = r.left + (p ? p.x : r.width / 2);
        const clientY = r.top + (p ? p.y : r.height / 2);
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            dataTransfer: dt,
          }),
        );
      };
      const dt = new DataTransfer();
      const toEl = to as Element;
      fire(from, "dragstart", dt, rectOf(from));
      fire(toEl, "dragenter", dt, rectOf(toEl), point);
      fire(toEl, "dragover", dt, rectOf(toEl), point);
      fire(toEl, "drop", dt, rectOf(toEl), point);
      fire(from, "dragend", dt, rectOf(from));
    },
    [targetHandle, at] as const,
  );
}
