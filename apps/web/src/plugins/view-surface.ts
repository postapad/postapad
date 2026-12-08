// The Preact component of a plugin view: it creates the plugin's frame when the view opens and removes it when the view
// closes. A frame that stops by itself shows a notice with "Restart" and "Disable" instead of an empty pane.
import { h, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ViewPlacement } from "@postapad/plugin-api";
import { t, useLang } from "../i18n";
import { isViewExpanded } from "../views/store";
import type { WriteResult } from "../views/writeback";
import type { PluginLoader } from "./loader";
import type { StopReason } from "./sandbox/transport";

export interface PluginViewProps {
  loader: PluginLoader;
  pluginId: string;
  viewId: string;
  placements: readonly ViewPlacement[];
  title: string;
  report: (result: WriteResult) => void;
}

/** The placement to tell the plugin: where the view is shown now, within what the view declares. */
export function placementNow(allowed: readonly ViewPlacement[], expanded: boolean): ViewPlacement {
  const want: ViewPlacement = expanded ? "pane" : "side";
  return allowed.includes(want) ? want : (allowed[0] ?? want);
}

export function PluginViewSurface(p: PluginViewProps): ComponentChildren {
  useLang();
  const host = useRef<HTMLDivElement>(null);
  const [stopped, setStopped] = useState<StopReason | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const el = host.current;
    if (!el || stopped) return;
    let frame: { close(): void } | null = null;
    try {
      frame = p.loader.openFrame(
        p.pluginId,
        {
          kind: "view",
          id: p.viewId,
          placement: placementNow(p.placements, isViewExpanded()),
        },
        el,
        {
          report: p.report,
          onStop: (reason) => {
            if (reason !== "closed") setStopped(reason);
          },
        },
        p.title,
      );
    } catch {
      setStopped("failed");
    }
    return () => {
      frame?.close();
    };
  }, [p.loader, p.pluginId, p.viewId, attempt, stopped === null]);
  return h(
    "div",
    { class: "plugin-view", "data-testid": "plugin-view" },
    stopped
      ? h(
          "div",
          { class: "plugin-view-notice", role: "alert" },
          h("span", null, t("plugins.view.stopped", "This plugin stopped.")),
          h(
            "button",
            {
              type: "button",
              class: "btn btn--sm",
              onClick: () => {
                p.loader.restart(p.pluginId);
                setStopped(null);
                setAttempt((n) => n + 1);
              },
            },
            t("plugins.view.restart", "Restart"),
          ),
          h(
            "button",
            {
              type: "button",
              class: "btn btn--sm",
              onClick: () => {
                void p.loader.disable(p.pluginId);
              },
            },
            t("plugins.view.disable", "Disable"),
          ),
        )
      : null,
    h("div", {
      ref: host,
      class: "plugin-view-host",
      style: stopped ? "display:none" : "display:contents",
    }),
  );
}
