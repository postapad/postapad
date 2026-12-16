// App-level error boundary: a render error is logged and replaced by a message with a way to reload, instead of a
// frozen or blank page. The message carries no note content.
import { Component, type ComponentChildren } from "preact";
import { t } from "../i18n";
import { log } from "./log";
import { errorClass, stackFrames } from "./log-core";

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<
  { children?: ComponentChildren; where: string },
  State
> {
  override state: State = { failed: false };

  override componentDidCatch(error: unknown): void {
    log.error("render", "render error", {
      where: this.props.where,
      class: errorClass(error),
      frames: stackFrames(error instanceof Error ? error.stack : undefined),
    });
    this.setState({ failed: true });
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" class="app-error" data-testid="app-error" style="padding:16px">
        <p>
          {t(
            "debug.renderError",
            "Something went wrong while drawing this part of the app. Reload to continue; Help > Debug log has the details.",
          )}
        </p>
        <button
          type="button"
          class="btn"
          data-testid="app-error-reload"
          onClick={() => location.reload()}
        >
          {t("debug.reload", "Reload")}
        </button>
      </div>
    );
  }
}
