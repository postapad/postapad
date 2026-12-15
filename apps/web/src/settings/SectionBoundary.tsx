// A render error inside one Settings section must not freeze the whole dialog (an unhandled render error leaves the
// tree stale, so the rail stops responding). The section shows a message instead and the rest keeps working.
import { Component, type ComponentChildren } from "preact";
import { t } from "../i18n";

interface State {
  error: unknown;
}

export class SectionBoundary extends Component<{ children?: ComponentChildren }, State> {
  override state: State = { error: null };

  override componentDidCatch(error: unknown): void {
    this.setState({ error: error ?? new Error("unknown") });
  }

  override render() {
    if (this.state.error === null) return this.props.children;
    const e = this.state.error;
    return (
      <p class="settings-note" role="alert" data-testid="settings-section-error">
        {t("settings.section.failed", "This part of Settings could not be shown: {why}", {
          why: e instanceof Error && e.message ? e.message : "unknown error",
        })}{" "}
        <button type="button" class="btn btn--sm" onClick={() => this.setState({ error: null })}>
          {t("settings.section.retry", "Try again")}
        </button>
      </p>
    );
  }
}
