// The chip of a note link with no text: the target's current title drawn in place of `[[ID]]`. The stored text is
// never changed; the chip is replaced by the raw link while a selection touches it (Formatted mode).
import { WidgetType } from "@codemirror/view";
import { DUE_MARK, START_MARK } from "@postapad/core";
import { createIconElement } from "../../icons/Icon";

export class LinkTitleWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly cls: string,
    readonly title?: string,
  ) {
    super();
  }
  override eq(other: LinkTitleWidget): boolean {
    return other.text === this.text && other.cls === this.cls && other.title === this.title;
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = this.cls;
    // A due or start mark leads with its emoji sign: draw a monochrome icon instead (display only).
    const sign = this.text.startsWith(DUE_MARK)
      ? DUE_MARK
      : this.text.startsWith(START_MARK)
        ? START_MARK
        : "";
    if (sign) {
      s.append(
        createIconElement(sign === DUE_MARK ? "calendar" : "start"),
        this.text.slice(sign.length).trimStart(),
      );
    } else s.textContent = this.text;
    if (this.title) s.title = this.title;
    return s;
  }
}
