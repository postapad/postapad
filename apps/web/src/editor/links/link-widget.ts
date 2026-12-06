// The chip of a note link with no text: the target's current title drawn in place of `[[ID]]`. The stored text is
// never changed; the chip is replaced by the raw link while a selection touches it (Formatted mode).
import { WidgetType } from "@codemirror/view";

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
    s.textContent = this.text;
    if (this.title) s.title = this.title;
    return s;
  }
}
